const SENSITIVE_ENV_KEY = /(SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL)/;
const MASKED_VALUE = "********";

export function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_ENV_KEY.test(key.toUpperCase());
}

function maskUrlUserinfoPassword(value: string): string {
  return value.replace(
    /^([A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#@\s:]+):[^/?#@\s]*@/,
    `$1:${MASKED_VALUE}@`,
  );
}

export function maskEnvValue(key: string, value: string, showSecrets = false): string {
  if (showSecrets || value.length === 0) return value;
  const normalizedKey = key.toUpperCase();
  if (isSensitiveEnvKey(normalizedKey)) return MASKED_VALUE;
  if (normalizedKey === "DATABASE_URL" || normalizedKey.endsWith("_URL")) {
    return maskUrlUserinfoPassword(value);
  }
  return value;
}

export function quoteShellValue(value: string): string {
  if (value === "") return "\"\"";
  return `'${value.replaceAll("'", "'\\''")}'`;
}
