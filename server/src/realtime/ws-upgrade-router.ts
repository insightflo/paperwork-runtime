import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";

/**
 * Synchronous route-dispatch handler for HTTP `upgrade` requests.
 * Must return `true` synchronously when it claims the request (even if auth/upgrade
 * completes asynchronously), or `false` to pass the request to the next handler.
 */
export type WsUpgradeHandler = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  url: URL,
) => boolean;

/** Write an HTTP rejection response on a raw upgrade socket and close it immediately. */
export function rejectUpgrade(socket: Duplex, statusLine: string, message: string): void {
  const safeStatus = statusLine.replace(/[\r\n]+/g, " ").trim() || "400 Bad Request";
  const safeMessage = message.replace(/[\r\n]+/g, " ").trim();
  try {
    if (!socket.destroyed) {
      socket.write(
        `HTTP/1.1 ${safeStatus}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${safeMessage}`,
      );
    }
  } finally {
    socket.destroy();
  }
}

/**
 * Attach a single `upgrade` listener that dispatches across ordered handlers and
 * destroys unmatched sockets only after every handler returns `false`.
 */
export function attachWsUpgradeRouter(
  server: HttpServer,
  handlers: readonly WsUpgradeHandler[],
): () => void {
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!req.url) {
      rejectUpgrade(socket, "400 Bad Request", "missing url");
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      rejectUpgrade(socket, "400 Bad Request", "invalid url");
      return;
    }

    for (const handler of handlers) {
      if (handler(req, socket, head, url)) {
        return;
      }
    }

    socket.destroy();
  };

  server.on("upgrade", onUpgrade);
  return () => {
    server.off("upgrade", onUpgrade);
  };
}
