import { describe, expect, it } from "vitest";
import { redactPromptSecrets } from "../services/prompt-redaction-guard.js";

const jwtToken = `eyJ${"a".repeat(10)}.${"b".repeat(10)}.${"c".repeat(10)}`;
const bearerToken = "abcdefghijklmnop";
const openAiKey = "sk-abcdefghijklmnopqrstuvwxyz";
const gitHubKey = "ghp_abcdefghijklmnopqrstuvwxyz";
const awsKey = "AKIA0123456789ABCDEF";
const privateKeyBlock = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIEpAIBAAKCAQEA70123456789abcdef",
  "-----END RSA PRIVATE KEY-----",
].join("\n");

describe("redactPromptSecrets", () => {
  it("passes clean text through without redactions", () => {
    const input = "ordinary prompt with https://example.com/public and no secrets";

    expect(redactPromptSecrets(input)).toEqual({
      sanitized: input,
      redactionCount: 0,
      kinds: [],
    });
  });

  it("redacts OpenAI, GitHub, and AWS api keys", () => {
    const input = [
      `OpenAI ${openAiKey}`,
      `GitHub ${gitHubKey}`,
      `AWS ${awsKey}`,
    ].join("\n");

    const result = redactPromptSecrets(input);

    expect(result.sanitized).toBe([
      "OpenAI [REDACTED]",
      "GitHub [REDACTED]",
      "AWS [REDACTED]",
    ].join("\n"));
    expect(result.redactionCount).toBe(3);
    expect(result.kinds).toEqual(["api_key"]);
  });

  it("redacts a bearer token while preserving the Bearer prefix", () => {
    const result = redactPromptSecrets(`Authorization: Bearer ${bearerToken}`);

    expect(result.sanitized).toBe("Authorization: Bearer [REDACTED]");
    expect(result.redactionCount).toBe(1);
    expect(result.kinds).toEqual(["bearer_token"]);
  });

  it("redacts a JWT", () => {
    const result = redactPromptSecrets(`jwt ${jwtToken}`);

    expect(result.sanitized).toBe("jwt [REDACTED]");
    expect(result.redactionCount).toBe(1);
    expect(result.kinds).toEqual(["jwt"]);
  });

  it("redacts a PEM private key block", () => {
    const input = `before\n${privateKeyBlock}\nafter`;

    const result = redactPromptSecrets(input);

    expect(result.sanitized).toBe("before\n[REDACTED]\nafter");
    expect(result.redactionCount).toBe(1);
    expect(result.kinds).toEqual(["private_key_block"]);
  });

  it("redacts only the password in a basic auth URL", () => {
    const input = "use https://service-user:secret-password@example.com/path now";

    const result = redactPromptSecrets(input);

    expect(result.sanitized).toBe("use https://service-user:[REDACTED]@example.com/path now");
    expect(result.redactionCount).toBe(1);
    expect(result.kinds).toEqual(["basic_auth_url"]);
  });

  it("deduplicates kinds while preserving first-match order and counting every occurrence", () => {
    const repeatedApiKey = "sk-abcdefghijklmnop";
    const input = [
      `api ${repeatedApiKey}`,
      `api-again ${repeatedApiKey}`,
      `jwt ${jwtToken}`,
      `bearer Bearer ${bearerToken}`,
      "basic https://user:password@example.com/path",
      `pem ${privateKeyBlock}`,
    ].join("\n");

    const result = redactPromptSecrets(input);

    expect(result.sanitized).toBe([
      "api [REDACTED]",
      "api-again [REDACTED]",
      "jwt [REDACTED]",
      "bearer Bearer [REDACTED]",
      "basic https://user:[REDACTED]@example.com/path",
      "pem [REDACTED]",
    ].join("\n"));
    expect(result.redactionCount).toBe(6);
    expect(result.kinds).toEqual([
      "api_key",
      "jwt",
      "bearer_token",
      "basic_auth_url",
      "private_key_block",
    ]);
  });

  it("uses a custom replacement literally", () => {
    const input = `https://user:password@example.com Bearer ${bearerToken}`;

    const result = redactPromptSecrets(input, "<hidden>$&");

    expect(result.sanitized).toBe("https://user:<hidden>$&@example.com Bearer <hidden>$&");
    expect(result.redactionCount).toBe(2);
    expect(result.kinds).toEqual(["basic_auth_url", "bearer_token"]);
  });
});
