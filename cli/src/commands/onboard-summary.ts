export type OnboardSummaryOptions = {
  baseUrl: string;
  deploymentMode: string;
  exposure?: string;
  configPath: string;
};

export type OnboardConfigPreview = {
  database?: { mode?: string };
  llm?: { provider?: string };
  logging?: { mode?: string; logDir?: string };
  server?: {
    deploymentMode?: string;
    exposure?: string;
    host?: string;
    port?: number;
    allowedHostnames?: string[];
  };
  auth?: { baseUrlMode?: string; publicBaseUrl?: string };
  storage?: { provider?: string };
  secrets?: { provider?: string; strictMode?: boolean };
};

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function formatOnboardSummary(options: OnboardSummaryOptions): string {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const deployment = options.exposure
    ? `${options.deploymentMode}/${options.exposure}`
    : options.deploymentMode;

  return [
    `Base URL: ${baseUrl}`,
    "Start server: paperwork run",
    `First-run setup: ${baseUrl}/get-started`,
    `Deployment mode: ${deployment}`,
    `Config: ${options.configPath}`,
    "Validate setup: paperwork doctor",
  ].join("\n");
}

export function formatOnboardConfigSummary(config: OnboardConfigPreview): string {
  const server = config.server ?? {};
  const auth = config.auth ?? {};
  const host = server.host ?? "127.0.0.1";
  const port = server.port ?? 3100;
  const mode = server.deploymentMode ?? "local_trusted";
  const exposure = server.exposure ?? "private";
  const allowedHosts = server.allowedHostnames?.length
    ? server.allowedHostnames.join(", ")
    : "(loopback only)";
  const loggingMode = config.logging?.mode ?? "file";
  const loggingTarget = config.logging?.logDir ? ` -> ${config.logging.logDir}` : "";

  return [
    `Database: ${config.database?.mode ?? "embedded-postgres"}`,
    `LLM: ${config.llm?.provider ?? "not configured"}`,
    `Logging: ${loggingMode}${loggingTarget}`,
    `Server: ${mode}/${exposure} @ ${host}:${port}`,
    `Allowed hosts: ${allowedHosts}`,
    `Auth URL mode: ${auth.baseUrlMode ?? "auto"}${auth.publicBaseUrl ? ` (${auth.publicBaseUrl})` : ""}`,
    `Storage: ${config.storage?.provider ?? "local_disk"}`,
    `Secrets: ${config.secrets?.provider ?? "local_encrypted"} (strict mode ${config.secrets?.strictMode ? "on" : "off"})`,
  ].join("\n");
}

function baseUrlFromConfig(server: OnboardConfigPreview["server"]): string {
  const host = server?.host ?? "127.0.0.1";
  const hostForUrl = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${hostForUrl}:${server?.port ?? 3100}`;
}

export function formatOnboardDryRun(config: OnboardConfigPreview, configPath: string): string {
  const server = config.server ?? {};
  return [
    `Config path: ${configPath}`,
    formatOnboardConfigSummary(config),
    formatOnboardSummary({
      baseUrl: baseUrlFromConfig(server),
      deploymentMode: server.deploymentMode ?? "local_trusted",
      exposure: server.exposure ?? "private",
      configPath,
    }),
    "Dry run: no files written and no directories created.",
  ].join("\n");
}
