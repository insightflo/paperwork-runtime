import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CompanySecret } from "@paperwork/shared";
import type { CompanyDataStorageConfig } from "@paperwork/shared/validators/company-data-storage";
import { CheckCircle2, Database, Plus, XCircle } from "lucide-react";
import { dataStorageApi, type DataStorageConnectionTest } from "../api/company-data-storage";
import { secretsApi } from "../api/secrets";
import { useToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type StorageForm = {
  provider: "local_disk" | "s3";
  endpoint: string;
  region: string;
  bucket: string;
  keyPrefix: string;
  forcePathStyle: boolean;
  accessKeySecretId: string;
  secretAccessKeySecretId: string;
};
type SecretTarget = "access" | "secret";

const LOCAL_DISK_CONFIG: CompanyDataStorageConfig = { provider: "local_disk" };

function formFromConfig(config?: CompanyDataStorageConfig): StorageForm {
  if (config?.provider === "s3") {
    return {
      provider: "s3", endpoint: config.endpoint, region: config.region, bucket: config.bucket,
      keyPrefix: config.keyPrefix ?? "", forcePathStyle: Boolean(config.forcePathStyle),
      accessKeySecretId: config.accessKeySecretId, secretAccessKeySecretId: config.secretAccessKeySecretId,
    };
  }
  return {
    provider: "local_disk", endpoint: "", region: "us-east-1", bucket: "", keyPrefix: "",
    forcePathStyle: false, accessKeySecretId: "", secretAccessKeySecretId: "",
  };
}

function configFromForm(form: StorageForm): CompanyDataStorageConfig {
  if (form.provider === "local_disk") return LOCAL_DISK_CONFIG;
  return {
    provider: "s3", endpoint: form.endpoint.trim(), region: form.region.trim(), bucket: form.bucket.trim(),
    keyPrefix: form.keyPrefix.trim(), forcePathStyle: form.forcePathStyle,
    accessKeySecretId: form.accessKeySecretId, secretAccessKeySecretId: form.secretAccessKeySecretId,
  };
}

const FIELD_CLASS =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-ring/25 disabled:opacity-50";
const CTA_CLASS =
  "h-8 bg-primary text-xs text-primary-foreground hover:bg-primary/90";
const OUTLINE_BTN_CLASS =
  "h-8 border-border bg-card text-xs text-foreground hover:bg-accent hover:text-accent-foreground";
const GHOST_BTN_CLASS =
  "h-8 text-xs text-muted-foreground hover:bg-accent hover:text-foreground";

function SecretSelect({ label, value, onChange, secrets, disabled }: {
  label: string; value: string; onChange: (value: string) => void; secrets: CompanySecret[]; disabled: boolean;
}) {
  return (
    <label className="block space-y-1.5 text-sm">
      <span className="block text-xs font-medium text-muted-foreground">{label}</span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        className={FIELD_CLASS}
      >
        <option value="">Select a saved secret</option>
        {secrets.map((secret) => <option key={secret.id} value={secret.id}>{secret.name}</option>)}
      </select>
    </label>
  );
}

export function CompanyDataStorageSettings({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const storageKey = ["company-data-storage", companyId] as const;
  const storageQuery = useQuery({ queryKey: storageKey, queryFn: () => dataStorageApi.get(companyId) });
  const secretsQuery = useQuery({ queryKey: queryKeys.secrets.list(companyId), queryFn: () => secretsApi.list(companyId) });
  const [form, setForm] = useState(() => formFromConfig(storageQuery.data));
  const [createTarget, setCreateTarget] = useState<SecretTarget | null>(null);
  const [newSecretName, setNewSecretName] = useState("");
  const [newSecretValue, setNewSecretValue] = useState("");
  const [testResult, setTestResult] = useState<DataStorageConnectionTest | null>(null);
  const loadedConfigRef = useRef<string | null>(null);

  useEffect(() => {
    const loadedConfigKey = `${companyId}:${JSON.stringify(storageQuery.data ?? LOCAL_DISK_CONFIG)}`;
    if (loadedConfigRef.current !== loadedConfigKey) {
      loadedConfigRef.current = loadedConfigKey;
      setForm(formFromConfig(storageQuery.data));
      setTestResult(null);
    }
  }, [companyId, storageQuery.data]);

  const createSecret = useMutation({
    mutationFn: (input: { target: SecretTarget; name: string; value: string }) =>
      secretsApi.create(companyId, { name: input.name, value: input.value }),
    onSuccess: async (secret, input) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.secrets.list(companyId) });
      setForm((current) => input.target === "access"
        ? { ...current, accessKeySecretId: secret.id }
        : { ...current, secretAccessKeySecretId: secret.id });
      setCreateTarget(null); setNewSecretName(""); setNewSecretValue("");
      pushToast({ tone: "success", title: "Secret created", body: secret.name });
    },
    onError: (error) => pushToast({ tone: "error", title: "Secret creation failed", body: error instanceof Error ? error.message : "Failed to create secret." }),
  });

  const saveStorage = useMutation({
    mutationFn: () => dataStorageApi.save(companyId, configFromForm(form)),
    onSuccess: (config) => {
      queryClient.setQueryData(storageKey, config); setForm(formFromConfig(config)); setTestResult(null);
      pushToast({ tone: "success", title: "Shared Data Storage saved", body: config.provider === "s3" ? "S3-compatible shared data storage is enabled." : "Shared Data Storage uses Paperwork local disk." });
    },
    onError: (error) => pushToast({ tone: "error", title: "Storage settings could not be saved", body: error instanceof Error ? error.message : "Please review the settings." }),
  });

  const testConnection = useMutation({
    mutationFn: () => dataStorageApi.test(companyId),
    onSuccess: (result) => {
      setTestResult(result);
      pushToast({ tone: result.ok ? "success" : "error", title: result.ok ? "Shared Data Storage connection verified" : "Shared Data Storage connection failed", body: result.error });
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : "Unable to test the saved shared-data connection.";
      setTestResult({ ok: false, provider: "s3", error: message });
      pushToast({ tone: "error", title: "Shared Data Storage connection failed", body: message });
    },
  });

  const currentConfig = configFromForm(form);
  const savedConfig = storageQuery.data ?? LOCAL_DISK_CONFIG;
  const isSaved = JSON.stringify(currentConfig) === JSON.stringify(savedConfig);
  const s3Complete = Boolean(form.endpoint.trim() && form.region.trim() && form.bucket.trim() && form.keyPrefix.trim() && form.accessKeySecretId && form.secretAccessKeySecretId);
  const secrets = secretsQuery.data ?? [];
  const secretSelectDisabled = secretsQuery.isPending || secretsQuery.isError || createSecret.isPending;

  function beginSecret(target: SecretTarget) {
    setCreateTarget(target); setNewSecretName(target === "access" ? "S3 access key" : "S3 secret access key"); setNewSecretValue("");
  }

  return (
    <section className="space-y-2 tabular-nums">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          <Database className="size-3.5 text-primary" />
          Shared Data Storage
        </div>
        <div className="flex items-center gap-1.5 text-[11px]">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-medium ${
              savedConfig.provider === "s3"
                ? "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]"
                : "border-border bg-muted text-muted-foreground"
            }`}
          >
            <span
              aria-hidden
              className={`size-1.5 rounded-full ${
                savedConfig.provider === "s3"
                  ? "bg-[var(--pw-token-success)]"
                  : "bg-muted-foreground/60"
              }`}
            />
            {savedConfig.provider === "s3" ? "S3 Shared" : "Local Disk"}
          </span>
          {!isSaved ? (
            <span className="inline-flex items-center rounded-full border border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] px-2 py-0.5 font-medium text-[var(--pw-token-warning-text)]">
              Unsaved
            </span>
          ) : null}
        </div>
      </div>
      <div className="tactile-card space-y-4 rounded-xl border border-border bg-card px-4 py-4">
        <div className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/60 p-3">
          <div className="mt-0.5 rounded-md border border-border bg-card p-1.5 text-primary">
            <Database className="size-3.5" />
          </div>
          <div className="space-y-1 text-xs leading-relaxed text-muted-foreground text-pretty">
            <p>Normalized, cumulative source data for this company. External workflows such as n8n place raw responses in a separate incoming store and write the normalized history and latest snapshots here; Paperwork agents read and append to this cumulative data.</p>
            <p>
              Example layout:{" "}
              <code className="rounded border border-border bg-card px-1 py-0.5 font-mono text-[11px] text-foreground">
                &lt;prefix&gt;/&lt;category&gt;/latest.json
              </code>{" "}
              and{" "}
              <code className="rounded border border-border bg-card px-1 py-0.5 font-mono text-[11px] text-foreground">
                &lt;prefix&gt;/&lt;category&gt;/history/&lt;timestamp&gt;.json
              </code>{" "}
              for change detection. Final deliverables belong in Work-product Storage, not here.
            </p>
          </div>
        </div>
        <label className="block space-y-1.5 text-sm">
          <span className="block text-xs font-medium text-muted-foreground">Data storage mode</span>
          <select
            value={form.provider}
            onChange={(event) => setForm({ ...form, provider: event.target.value === "s3" ? "s3" : "local_disk" })}
            className={FIELD_CLASS}
          >
            <option value="local_disk">Local disk (Paperwork-managed company data folder)</option>
            <option value="s3">S3-compatible shared object storage</option>
          </select>
        </label>
        {storageQuery.isError ? <p role="alert" className="text-xs text-[var(--pw-token-danger-text)]">Current shared-data settings could not be loaded.</p> : null}
        {form.provider === "local_disk" ? (
          <p className="text-xs leading-relaxed text-muted-foreground text-pretty">Data stays on Paperwork local disk under a company-scoped folder. Agents read and write it through the company data API; no object-storage credentials are exposed.</p>
        ) : (
          <div className="space-y-3 border-t border-border pt-4">
            <p className="text-xs leading-relaxed text-muted-foreground text-pretty">The key prefix is the company data root. n8n must write the exact shared layout under this prefix; agents access the same keys through the data API. Operators must choose a unique prefix per company.</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1.5 text-sm">
                <span className="block text-xs font-medium text-muted-foreground">Endpoint</span>
                <Input className={FIELD_CLASS} value={form.endpoint} onChange={(event) => setForm({ ...form, endpoint: event.target.value })} placeholder="https://storage.example.com" />
              </label>
              <label className="block space-y-1.5 text-sm">
                <span className="block text-xs font-medium text-muted-foreground">Region</span>
                <Input className={FIELD_CLASS} value={form.region} onChange={(event) => setForm({ ...form, region: event.target.value })} placeholder="us-east-1" />
              </label>
              <label className="block space-y-1.5 text-sm">
                <span className="block text-xs font-medium text-muted-foreground">Bucket</span>
                <Input className={FIELD_CLASS} value={form.bucket} onChange={(event) => setForm({ ...form, bucket: event.target.value })} placeholder="shared-data" />
              </label>
              <label className="block space-y-1.5 text-sm">
                <span className="block text-xs font-medium text-muted-foreground">Key prefix (required company data root)</span>
                <Input className={FIELD_CLASS} value={form.keyPrefix} onChange={(event) => setForm({ ...form, keyPrefix: event.target.value })} placeholder="company-data" />
              </label>
            </div>
            <label className="flex items-center gap-2 text-xs font-medium text-foreground">
              <input
                type="checkbox"
                className="accent-primary"
                checked={form.forcePathStyle}
                onChange={(event) => setForm({ ...form, forcePathStyle: event.target.checked })}
              />
              Use path-style addressing
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <SecretSelect label="Access key secret" value={form.accessKeySecretId} onChange={(accessKeySecretId) => setForm({ ...form, accessKeySecretId })} secrets={secrets} disabled={secretSelectDisabled} />
              <SecretSelect label="Secret access key secret" value={form.secretAccessKeySecretId} onChange={(secretAccessKeySecretId) => setForm({ ...form, secretAccessKeySecretId })} secrets={secrets} disabled={secretSelectDisabled} />
            </div>
            {secretsQuery.isError ? <p role="alert" className="text-xs text-[var(--pw-token-danger-text)]">Saved secrets could not be loaded.</p> : null}
            {createTarget ? (
              <div className="space-y-2.5 rounded-lg border border-border bg-muted/60 p-3">
                <p className="text-xs text-muted-foreground text-pretty">Create a new {createTarget === "access" ? "access key" : "secret access key"} secret. Its value is masked and never shown again.</p>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Input aria-label="Secret name" className={FIELD_CLASS} value={newSecretName} onChange={(event) => setNewSecretName(event.target.value)} placeholder="Secret name" />
                  <Input aria-label="Secret value" className={FIELD_CLASS} type="password" value={newSecretValue} onChange={(event) => setNewSecretValue(event.target.value)} placeholder="Secret value" autoComplete="new-password" />
                </div>
                <div className="flex gap-2">
                  <Button type="button" size="sm" className={CTA_CLASS} onClick={() => createTarget && createSecret.mutate({ target: createTarget, name: newSecretName.trim(), value: newSecretValue })} disabled={createSecret.isPending || !newSecretName.trim() || !newSecretValue}>Create secret</Button>
                  <Button type="button" size="sm" variant="ghost" className={GHOST_BTN_CLASS} onClick={() => setCreateTarget(null)} disabled={createSecret.isPending}>Cancel</Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="ghost" className={GHOST_BTN_CLASS} onClick={() => beginSecret("access")}><Plus className="size-3.5" />New access-key secret</Button>
                <Button type="button" size="sm" variant="ghost" className={GHOST_BTN_CLASS} onClick={() => beginSecret("secret")}><Plus className="size-3.5" />New secret-access-key secret</Button>
              </div>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <Button type="button" size="sm" className={CTA_CLASS} onClick={() => saveStorage.mutate()} disabled={saveStorage.isPending || (form.provider === "s3" && !s3Complete)}>
            {saveStorage.isPending ? "Saving…" : "Save shared-data settings"}
          </Button>
          {form.provider === "s3" ? (
            <Button type="button" size="sm" variant="outline" className={OUTLINE_BTN_CLASS} onClick={() => testConnection.mutate()} disabled={!isSaved || testConnection.isPending}>
              {testConnection.isPending ? "Testing…" : "Test saved shared-data connection"}
            </Button>
          ) : null}
        </div>
        {form.provider === "s3" && !isSaved ? <p className="text-xs text-[var(--pw-token-warning-text)]">Save changes before testing the shared-data connection.</p> : null}
        {saveStorage.isError ? <p role="alert" className="text-xs text-[var(--pw-token-danger-text)]">{saveStorage.error instanceof Error ? saveStorage.error.message : "Shared-data settings could not be saved."}</p> : null}
        {testResult ? (
          <p role={testResult.ok ? "status" : "alert"}
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs ${
              testResult.ok
                ? "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]"
                : "border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] text-[var(--pw-token-danger-text)]"
            }`}
          >
            {testResult.ok ? <CheckCircle2 className="size-3.5 shrink-0" /> : <XCircle className="size-3.5 shrink-0" />}
            <span>{testResult.ok ? "Shared-data connection verified." : testResult.error ?? "Shared-data connection failed."}</span>
          </p>
        ) : null}
      </div>
    </section>
  );
}
