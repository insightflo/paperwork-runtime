import { useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { ApiError } from "../../api/client";
import { enterpriseBotsApi, type EnterpriseBotTeam } from "../../api/enterprise-bots";

export interface CreateTeamInlineProps {
  companyId: string;
  onCreated: (team: EnterpriseBotTeam) => void;
  className?: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return "That team slug is already in use.";
    if (error.status === 400) return error.message;
  }
  return error instanceof Error ? error.message : "Failed to create team.";
}

export function CreateTeamInline({ companyId, onCreated, className = "" }: CreateTeamInlineProps) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending || !name.trim()) return;
    setPending(true);
    setError(null);
    try {
      const team = await enterpriseBotsApi.createTeam(companyId, {
        name: name.trim(),
        ...(slug.trim() ? { slug: slug.trim() } : {}),
      });
      setName("");
      setSlug("");
      onCreated(team);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      onSubmit={(event) => void submit(event)}
      className={`flex flex-wrap items-end gap-2 rounded-xl border border-border bg-card p-3 ${className}`.trim()}
      data-create-team-inline
    >
      <label className="min-w-44 flex-1 text-[11px] font-medium text-muted-foreground">
        Team name
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          aria-label="Team name"
          maxLength={120}
          required
          className="mt-1 h-8 w-full rounded-lg border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
          placeholder="Revenue Operations"
        />
      </label>
      <label className="min-w-36 flex-1 text-[11px] font-medium text-muted-foreground">
        Slug <span className="font-normal">(optional)</span>
        <input
          value={slug}
          onChange={(event) => setSlug(event.target.value)}
          aria-label="Team slug"
          maxLength={64}
          className="mt-1 h-8 w-full rounded-lg border border-border bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-primary"
          placeholder="revenue-operations"
        />
      </label>
      <button
        type="submit"
        disabled={pending || !name.trim()}
        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Plus className="h-3.5 w-3.5" aria-hidden />
        {pending ? "Creating..." : "Create team"}
      </button>
      {error && (
        <p role="alert" className="w-full text-xs text-destructive" data-create-team-error>
          {error}
        </p>
      )}
    </form>
  );
}
