import path from "node:path";
import fs from "node:fs";
import pino from "pino";
import { pinoHttp } from "pino-http";
import { readConfigFile } from "../config-file.js";
import { resolveDefaultLogsDir, resolveHomeAwarePath } from "../home-paths.js";
import { httpLogIgnore } from "./http-log-fields.js";
import {
  omitResponseAccessLogField,
  redactSensitiveQueryValue,
  redactSensitiveUrlQuery,
  resolveHttpAccessLogLevel,
  serializeAccessLogRequest,
  serializeAccessLogResponse,
} from "./http-log-output.js";

function resolveServerLogDir(): string {
  const envOverride = process.env.PAPERCLIP_LOG_DIR?.trim();
  if (envOverride) return resolveHomeAwarePath(envOverride);

  const fileLogDir = readConfigFile()?.logging.logDir?.trim();
  if (fileLogDir) return resolveHomeAwarePath(fileLogDir);

  return resolveDefaultLogsDir();
}

const logDir = resolveServerLogDir();
fs.mkdirSync(logDir, { recursive: true });

const logFile = path.join(logDir, "server.log");

function accessLogUrl(url: string | undefined): string | undefined {
  return typeof url === "string" ? redactSensitiveUrlQuery(url) : url;
}

const sharedOpts = {
  translateTime: "HH:MM:ss",
  ignore: "pid,hostname",
  singleLine: true,
};

export const logger = pino({
  level: "debug",
}, pino.transport({
  targets: [
    {
      target: "pino-pretty",
      options: { ...sharedOpts, ignore: httpLogIgnore, colorize: true, destination: 1 },
      level: "info",
    },
    {
      target: "pino-pretty",
      options: { ...sharedOpts, ignore: httpLogIgnore, colorize: false, destination: logFile, mkdir: true },
      level: "debug",
    },
  ],
}));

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
    if (res.statusCode >= 400) {
      const ctx = (res as any).__errorContext;
      if (ctx) {
        return {
          errorContext: ctx.error,
          reqBody: ctx.reqBody,
          reqParams: ctx.reqParams,
          reqQuery: redactSensitiveQueryValue(ctx.reqQuery),
        };
      }
      const props: Record<string, unknown> = {};
      const { body, params, query } = req as any;
      if (body && typeof body === "object" && Object.keys(body).length > 0) {
        props.reqBody = body;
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
    return {};
  },
});
