type HttpTransportTimeoutTarget = {
  keepAliveTimeout: number;
  headersTimeout: number;
};

export const HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS = 125_000;
export const HTTP_SERVER_HEADERS_TIMEOUT_MS = 130_000;

export function configureHttpServerTransport<T extends HttpTransportTimeoutTarget>(server: T): T {
  server.keepAliveTimeout = HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HTTP_SERVER_HEADERS_TIMEOUT_MS;
  return server;
}
