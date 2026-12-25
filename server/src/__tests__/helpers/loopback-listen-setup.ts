// server/src/__tests__/helpers/loopback-listen-setup.ts
//
// [purpose] S1-40/S1-41: test servers must not share a port with another
// local program. supertest starts one server per request with listen(0) and
// no host, then reads address() in the same tick and connects to
// 127.0.0.1:<assigned port>. A no-host listen(0) binds the IPv6 wildcard
// '::'; on macOS the OS may hand out a wildcard port that another local
// process already holds on 127.0.0.1, and that program answers the request
// instead (measured 9/1000 foreign answers on this Mac, 0/1000 with an
// explicit 127.0.0.1 bind). This setup file binds exactly that call shape to
// the IPv4 loopback synchronously and leaves every other listen() call on
// the original Node path.
//
// [scope] Registered as a setupFile in server/vitest.config.ts, this runs
// once per test process before any suite loads. Product code never loads
// through this file: the product server always calls listen(port, host, cb),
// which does not match the patched call shape.
//
// [mechanics] listen(0) with an explicit host goes through the asynchronous
// dns.lookup path, so address() would still be null in the same tick and
// supertest would read no port. The synchronous internal entry point
// server._listen2('127.0.0.1', 0, 4, 511, -1, 0) creates the handle (and the
// pending 'listening' emission) immediately; it is the legacy alias Node
// keeps so wrappers like this one survive. If a future Node removes it, the
// wrapper falls back to the original behavior — a Node update can then bring
// the flakiness back, but it can never break a suite.
//
// [cluster] listenInCluster() would forward to the same _listen2 call in
// primary mode; test processes forked by vitest's forks pool have no
// NODE_UNIQUE_ID, so they are primaries and the direct _listen2 call is
// behaviorally identical. No suite in this repository uses cluster.

import net from "node:net";

// A Symbol marks the patch so repeated imports or a shared worker process
// can never double-wrap the prototype.
const LOOPBACK_LISTEN_PATCHED = Symbol("paperwork.test.loopbackListenPatched");

const originalListen = net.Server.prototype.listen;

// net.Server internals this wrapper mirrors. _listen2 has no public type, so
// this narrow structural view is the only cast for it.
type ServerInternals = {
  _handle?: unknown;
  _listeningId?: number;
  _listen2?: (
    address: string | null,
    port: number,
    addressType: number,
    backlog: number,
    fd: number,
    flags?: number,
  ) => void;
};

const serverPrototype = net.Server.prototype as net.Server &
  ServerInternals & { [LOOPBACK_LISTEN_PATCHED]?: boolean };

function ensureLoopbackListenPatched(): void {
  if (serverPrototype[LOOPBACK_LISTEN_PATCHED]) return;
  serverPrototype[LOOPBACK_LISTEN_PATCHED] = true;
  // Not an arrow function: the wrapper needs the receiver and the exact
  // call-site arguments, and the strict shape check below must treat
  // listen("0"), listen({ port: 0 }) and listen(0, host | callback) as
  // different calls.
  const patched = function patchedListen(this: net.Server) {
    const server = this as net.Server & ServerInternals;
    // A server that already has a handle must fall through to the original
    // so it throws ERR_SERVER_ALREADY_LISTEN instead of letting _listen2
    // re-listen the existing handle silently.
    if (arguments.length === 1 && arguments[0] === 0 && !server._handle) {
      const { _listen2: listen2 } = server;
      if (typeof listen2 === "function") {
        // Mirror the original listen() bookkeeping before binding: refresh
        // the listening id, then bind the IPv4 loopback with flags passed
        // explicitly as 0 (an IPv4 bind ignores them).
        server._listeningId = (server._listeningId ?? 0) + 1;
        listen2.call(server, "127.0.0.1", 0, 4, 511, -1, 0);
        // The handle exists now, so address() is readable in this tick
        // (supertest depends on that), and 'listening' still fires from
        // _listen2's own nextTick scheduling.
        return server;
      }
      // No _listen2 (future Node change): keep the original behavior.
    }
    return originalListen.apply(
      server,
      arguments as unknown as Parameters<typeof originalListen>,
    );
  } as unknown as typeof originalListen;
  serverPrototype.listen = patched;
}

ensureLoopbackListenPatched();

export { ensureLoopbackListenPatched, LOOPBACK_LISTEN_PATCHED, originalListen };
