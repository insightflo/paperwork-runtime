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

type HttpTransportShutdownTarget = {
  close(callback: (error?: Error) => void): void;
  closeIdleConnections(): void;
};

export function closeHttpServerForShutdown(server: HttpTransportShutdownTarget): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    const closeIdleTimer = setInterval(() => server.closeIdleConnections(), 100);
    closeIdleTimer.unref?.();
    server.close((error) => {
      clearInterval(closeIdleTimer);
      if (error) rejectClose(error);
      else resolveClose();
    });
    server.closeIdleConnections();
  });
}
