import type { Request, Response, NextFunction } from "express";
import { ZodError } from "zod";
import { HttpError } from "../errors.js";

export interface ErrorContext {
  error: { message: string; stack?: string; name?: string; details?: unknown; raw?: unknown };
  method: string;
  url: string;
  reqBody?: unknown;
  reqParams?: unknown;
  reqQuery?: unknown;
}

function attachErrorContext(
  req: Request,
  res: Response,
  payload: ErrorContext["error"],
  rawError?: Error,
) {
  (res as any).__errorContext = {
    error: payload,
    method: req.method,
    url: req.originalUrl,
    reqBody: req.body,
    reqParams: req.params,
    reqQuery: req.query,
  } satisfies ErrorContext;
  if (rawError) {
    (res as any).err = rawError;
  }
}

function hasPostgresInvalidTextRepresentationError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4; depth += 1) {
    if (!current || typeof current !== "object") return false;
    if ("code" in current && current.code === "22P02") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
) {
  if (req.method === "POST" &&
    /^\/api\/companies\/[^/]+\/tool-executions\/[^/]+\/progress\/?$/i.test(req.path) &&
    typeof err === "object" && err !== null && "type" in err && "status" in err &&
    ((err.type === "entity.parse.failed" && err.status === 400) ||
      (err.type === "entity.too.large" && err.status === 413))) {
    res.status(400).json({ error: "tool_progress_invalid_event" });
    return;
  }

  if (err instanceof HttpError) {
    const ownerHumanCard422 = err.status === 422 && req.method === "POST"
      && /^(?:\/api)?\/issues\/[^/]+\/owner-recovery\/decision\/?$/i.test(req.path);
    if (err.status >= 500 || ownerHumanCard422) {
      attachErrorContext(
        req,
        res,
        { message: err.message, stack: err.stack, name: err.name, details: err.details },
        err,
      );
    }
    res.status(err.status).json({
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({ error: "Validation error", details: err.errors });
    return;
  }

  if (hasPostgresInvalidTextRepresentationError(err)) {
    res.status(400).json({ error: "Invalid input syntax" });
    return;
  }

  const rootError = err instanceof Error ? err : new Error(String(err));
  attachErrorContext(
    req,
    res,
    err instanceof Error
      ? { message: err.message, stack: err.stack, name: err.name }
      : { message: String(err), raw: err, stack: rootError.stack, name: rootError.name },
    rootError,
  );

  res.status(500).json({ error: "Internal server error" });
}
