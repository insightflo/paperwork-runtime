import path from "node:path";
import fs from "node:fs";
import pino from "pino";
import { pinoHttp } from "pino-http";
import { readConfigFile } from "../config-file.js";
import { resolveDefaultLogsDir, resolveHomeAwarePath } from "../home-paths.js";
import { mostVerbosePinoLevel, resolveLogLevelConfig } from "../services/log-archive-config.js";
import { httpLogIgnore } from "./http-log-fields.js";
import {
  omitResponseAccessLogField,
  redactSensitiveQueryValue,
  redactSensitiveUrlQuery,
  resolveHttpAccessLogLevel,
  serializeAccessLogRequest,
  serializeAccessLogResponse,
} from "./http-log-output.js";

export function resolveServerLogDir(env: NodeJS.ProcessEnv = process.env): string {
  const envLogDir = resolveLogLevelConfig(env).logDir;
  if (envLogDir) return envLogDir;

  const fileLogDir = readConfigFile()?.logging.logDir?.trim();
  if (fileLogDir) return resolveHomeAwarePath(fileLogDir);

  return resolveDefaultLogsDir();
}

export function isOwnerHumanCardDecisionAccess(method: string | undefined, url: string | undefined, statusCode: number): boolean {
  return method === "POST" && statusCode === 422 && typeof url === "string"
    && /^(?:\/api)?\/issues\/[^/?]+\/owner-recovery\/decision\/?(?:\?|$)/i.test(url);
}

export function ownerHumanCardAccessLogProps(req: unknown, res: unknown, ctx: { error?: { details?: unknown }; reqParams?: unknown; reqQuery?: unknown } | undefined): Record<string, unknown> {
  const body = (ctx as { reqBody?: unknown } | undefined)?.reqBody ?? (req as { body?: unknown }).body;
  const details = ctx?.error?.details;
  const admissionCauseCode = details && typeof details === "object" && !Array.isArray(details)
    ? (details as Record<string, unknown>).admissionCauseCode : undefined;
  return {
    routePath: (req as { route?: { path?: string } }).route?.path ?? "/api/issues/:issueId/owner-recovery/decision",
    statusCode: (res as { statusCode?: number }).statusCode,
    ...(typeof admissionCauseCode === "string" ? { admissionCauseCode } : {}),
    reqBodyBytes: body === undefined ? 0 : JSON.stringify(body)?.length ?? 0,
    ...(ctx?.reqParams ? { reqParams: ctx.reqParams } : {}),
    ...(ctx?.reqQuery ? { reqQuery: redactSensitiveQueryValue(ctx.reqQuery) } : {}),
  };
}

function accessLogUrl(url: string | undefined): string | undefined {
  return typeof url === "string" ? redactSensitiveUrlQuery(url) : url;
}

const sharedOpts = {
  translateTime: "HH:MM:ss",
  ignore: "pid,hostname",
  singleLine: true,
};

export function buildLoggerConfig(env: NodeJS.ProcessEnv = process.env) {
  const resolved = resolveLogLevelConfig(env);
  const logDir = resolveServerLogDir(env);
  const logFile = path.join(logDir, "server.log");
  const targets: pino.TransportTargetOptions[] = [
    {
      target: "pino-pretty",
      options: { ...sharedOpts, ignore: httpLogIgnore, colorize: true, destination: 1 },
      level: resolved.consoleLevel,
    },
    {
      target: "pino-pretty",
      options: { ...sharedOpts, ignore: httpLogIgnore, colorize: false, destination: logFile, mkdir: true },
      level: resolved.fileLevel,
    },
  ];
  return {
    logDir,
    logFile,
    level: mostVerbosePinoLevel(resolved.level, resolved.consoleLevel, resolved.fileLevel),
    consoleLevel: resolved.consoleLevel,
    fileLevel: resolved.fileLevel,
    targets,
  };
}

const activeLoggerConfig = buildLoggerConfig(process.env);
fs.mkdirSync(activeLoggerConfig.logDir, { recursive: true });

export const logger = pino(
  { level: activeLoggerConfig.level },
  pino.transport({ targets: activeLoggerConfig.targets }),
);

export function buildHttpErrorLogProps(req: unknown, res: unknown): Record<string, unknown> {
  const statusCode = (res as { statusCode?: number }).statusCode ?? 0;
  if (statusCode < 400) return {};

  const ctx = (res as any).__errorContext;
  const method = (req as { method?: string }).method;
  const originalUrl = (req as { originalUrl?: unknown }).originalUrl;
  const url = (req as { url?: unknown }).url;
  const accessUrl = typeof originalUrl === "string" ? originalUrl : typeof url === "string" ? url : undefined;
  if (isOwnerHumanCardDecisionAccess(method, accessUrl, statusCode)) {
    return ownerHumanCardAccessLogProps(req, res, ctx);
  }
  if (ctx) {
    return {
      errorContext: ctx.error,
      reqBody: redactSensitiveQueryValue(ctx.reqBody),
      reqParams: ctx.reqParams,
      reqQuery: redactSensitiveQueryValue(ctx.reqQuery),
    };
  }

  const props: Record<string, unknown> = {};
  const { body, params, query } = req as any;
  if (body && typeof body === "object" && Object.keys(body).length > 0) {
    props.reqBody = redactSensitiveQueryValue(body);
  }
  if (params && typeof params === "object" && Object.keys(params).length > 0) {
    props.reqParams = params;
  }
  if (query && typeof query === "object" && Object.keys(query).length > 0) {
    props.reqQuery = redactSensitiveQueryValue(query);
  }
  if ((req as any).route?.path) {
    props.routePath = (req as any).route.path;
  }
  return props;
}

export const httpLogger = pinoHttp({
  logger,
  quietReqLogger: true,
  quietResLogger: true,
  wrapSerializers: false,
  serializers: {
    req: serializeAccessLogRequest,
    res: serializeAccessLogResponse,
  },
  customLogLevel(req, res, err) {
    return resolveHttpAccessLogLevel({
      method: req.method,
      url: req.url,
      statusCode: res.statusCode,
      hasError: Boolean(err),
    });
  },
  customSuccessObject(_req, _res, value) {
    return omitResponseAccessLogField(value);
  },
  customErrorObject(_req, _res, _err, value) {
    return omitResponseAccessLogField(value);
  },
  customSuccessMessage(req, res) {
    return `${req.method} ${accessLogUrl(req.url)} ${res.statusCode}`;
  },
  customErrorMessage(req, res, err) {
    const ctx = (res as any).__errorContext;
    const errMsg = ctx?.error?.message || err?.message || (res as any).err?.message || "unknown error";
    return `${req.method} ${accessLogUrl(req.url)} ${res.statusCode} — ${errMsg}`;
  },
  customProps(req, res) {
    return buildHttpErrorLogProps(req, res);
  },
});
