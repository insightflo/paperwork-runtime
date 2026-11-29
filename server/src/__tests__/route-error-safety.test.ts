import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";

function makeReq(): Request {
  return {
    method: "GET",
    originalUrl: "/api/companies/not-a-uuid/approvals",
    path: "/api/companies/not-a-uuid/approvals",
    body: {},
    params: { companyId: "not-a-uuid" },
    query: {},
  } as unknown as Request;
}

function makeRes(): Response {
  const res = {
    status: vi.fn(),
    json: vi.fn(),
  } as unknown as Response;
  (res.status as unknown as ReturnType<typeof vi.fn>).mockReturnValue(res);
  return res;
}

function postgresError(code: string) {
  return Object.assign(
    new Error('invalid input syntax for type uuid: "not-a-uuid"'),
    { code },
  );
}

describe("route error safety", () => {
  it("maps PostgreSQL invalid text representation errors to a clean 400", () => {
    const req = makeReq();
    const res = makeRes() as any;
    const next = vi.fn() as unknown as NextFunction;

    errorHandler(postgresError("22P02"), req, res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: "Invalid input syntax" });
    expect(res.__errorContext).toBeUndefined();
  });

  it("maps nested PostgreSQL invalid text representation causes to a clean 400", () => {
    const req = makeReq();
    const res = makeRes() as any;
    const next = vi.fn() as unknown as NextFunction;
    const wrapped = Object.assign(new Error("database query failed"), {
      cause: postgresError("22P02"),
    });

    errorHandler(wrapped, req, res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: "Invalid input syntax" });
  });

  it("keeps unrelated database errors as internal server errors", () => {
    const req = makeReq();
    const res = makeRes() as any;
    const next = vi.fn() as unknown as NextFunction;
    const err = postgresError("23505");

    errorHandler(err, req, res, next);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: "Internal server error" });
    expect(res.err).toBe(err);
  });
});
