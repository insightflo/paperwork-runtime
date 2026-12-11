import { useState } from "react";
import type { EndpointFolderGrant } from "../api/endpointBots";
import { BOT_CTA, FOLDER_MODE_LABELS, type FolderModeKey } from "../lib/bot-copy";
import { Button } from "./ui/button";

interface EndpointFolderGrantsEditorProps {
  botName: string;
  initialFolders: EndpointFolderGrant[];
  onSave: (folders: EndpointFolderGrant[]) => Promise<unknown>;
  onCancel: () => void;
}

const VALID_FOLDER_PATTERN = /^(?:~(?:[\\/]|$)|\/|[A-Za-z]:[\\/])/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/;
const MODES: readonly FolderModeKey[] = ["ro", "rw"];

export function normalizeEndpointFolderPath(raw: string, forComparison = false): string {
  const trimmed = raw.trim();
  const normalized = trimmed === "/" || trimmed === "~" || /^[A-Za-z]:[\\/]$/.test(trimmed)
    ? trimmed
    : trimmed.replace(/[\\/]+$/, "");
  if (forComparison && WINDOWS_DRIVE_PATTERN.test(normalized)) {
    return normalized.replace(/\\/g, "/").toLowerCase();
  }
  return normalized;
}

export function validateEndpointFolderPath(raw: string): string | null {
  const path = normalizeEndpointFolderPath(raw);
  if (!path) return "폴더 경로를 입력하세요.";
  if (path.split(/[\\/]+/).includes("..")) return "상위 폴더 이동(..)은 보안상 허용되지 않습니다.";
  if (!VALID_FOLDER_PATTERN.test(path)) return "~/... 또는 절대 경로로 입력하세요. 예: ~/Projects 또는 /Users/me/work";
  return null;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function ModeSegment({
  ariaLabel, value, disabled, onChange,
}: { ariaLabel: string; value: FolderModeKey; disabled: boolean; onChange: (mode: FolderModeKey) => void }) {
  return (
    <div role="group" aria-label={ariaLabel} className="inline-flex shrink-0 rounded-md border border-border bg-muted/60 p-0.5">
      {MODES.map((mode) => (
        <button key={mode} type="button" aria-pressed={value === mode} disabled={disabled} onClick={() => onChange(mode)}
          className={`rounded px-2 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
            value === mode
              ? mode === "rw" ? "bg-[var(--pw-amber-soft)] text-[var(--pw-amber)]" : "bg-card text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground"
          }`}>
          {FOLDER_MODE_LABELS[mode]}
        </button>
      ))}
    </div>
  );
}

/** Local editable copy of one endpoint bot's folder grants; saves only through the provided callback. */
export function EndpointFolderGrantsEditor({
  botName, initialFolders, onSave, onCancel,
}: EndpointFolderGrantsEditorProps) {
  const [folders, setFolders] = useState<EndpointFolderGrant[]>(initialFolders);
  const [newPath, setNewPath] = useState("");
  const [newMode, setNewMode] = useState<FolderModeKey>("ro");
  const [hint, setHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const addFolder = () => {
    const path = normalizeEndpointFolderPath(newPath);
    const compareKey = normalizeEndpointFolderPath(path, true);
    const problem = validateEndpointFolderPath(path)
      ?? (folders.some((folder) => normalizeEndpointFolderPath(folder.path, true) === compareKey) ? "이미 추가된 폴더입니다." : null);
    if (problem) { setHint(problem); return; }
    setFolders((current) => [...current, { path, mode: newMode }]);
    setNewPath("");
    setNewMode("ro");
    setHint(null);
  };

  const hasWriteGrant = newMode === "rw" || folders.some((folder) => folder.mode === "rw");

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(folders);
    } catch (saveError) {
      setError(errorMessage(saveError));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label={`${botName} 허용 폴더 편집`} className="space-y-3 rounded-lg border border-border bg-background p-3">
      <div className="space-y-1">
        <h4 className="text-sm font-semibold text-balance text-foreground">허용 폴더 편집</h4>
        <p className="text-xs text-pretty text-muted-foreground">
          홈 상대 경로 또는 절대 경로만 추가할 수 있습니다. (예: ~/Projects 또는 /Users/me/work)
        </p>
      </div>

      {folders.length > 0 ? (
        <ul aria-label="편집 중인 허용 폴더" className="space-y-2">
          {folders.map((folder, index) => (
            <li key={folder.path} className="flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 break-all text-xs text-foreground">{folder.path}</code>
              <span className={folder.mode === "rw"
                ? "rounded-full border border-[var(--pw-amber)]/35 bg-[var(--pw-amber-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--pw-amber)]"
                : "rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"}>
                {folder.mode === "rw" ? "읽기·쓰기 주의" : FOLDER_MODE_LABELS.ro}
              </span>
              <select
                aria-label={`${folder.path} 권한`}
                value={folder.mode}
                disabled={saving}
                onChange={(event) => {
                  const mode: FolderModeKey = event.target.value === "rw" ? "rw" : "ro";
                  setFolders((current) => current.map((item, i) => (i === index ? { ...item, mode } : item)));
                }}
                className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
              >
                {MODES.map((mode) => <option key={mode} value={mode}>{FOLDER_MODE_LABELS[mode]}</option>)}
              </select>
              <Button type="button" variant="outline" size="sm" aria-label={`${folder.path} 폴더 제거`} disabled={saving}
                onClick={() => setFolders((current) => current.filter((_, i) => i !== index))}>
                제거
              </Button>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted-foreground">편집 중인 허용 폴더가 없습니다</p>}

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <input
          aria-label="추가할 폴더 절대 경로"
          value={newPath}
          disabled={saving}
          onChange={(event) => { setNewPath(event.target.value); if (hint) setHint(null); }}
          placeholder="예: ~/Projects 또는 /Users/me/work"
          className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground"
        />
        <ModeSegment ariaLabel="추가할 폴더 권한" value={newMode} disabled={saving} onChange={setNewMode} />
        <Button type="button" variant="outline" aria-label="폴더 추가" disabled={saving} onClick={addFolder}>
          폴더 추가
        </Button>
      </div>
      {hint && <p role="alert" className="text-sm text-[var(--pw-amber)]">{hint}</p>}
      {hasWriteGrant && (
        <p role="status" className="rounded-md border border-[var(--pw-amber)]/35 bg-[var(--pw-amber-soft)] px-3 py-2 text-xs text-[var(--pw-amber)]">
          읽기·쓰기 권한이 켜진 폴더는 로컬 파일이 수정·삭제될 수 있습니다. 꼭 필요한 작업 폴더에만 허용하세요.
        </p>
      )}

      <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-3">
        <Button type="button" variant="outline" aria-label="폴더 편집 취소" disabled={saving} onClick={onCancel}>
          {BOT_CTA.cancel}
        </Button>
        <Button type="button" aria-label="폴더 저장" disabled={saving} onClick={() => void save()}>
          {saving ? "저장 중…" : BOT_CTA.saveChanges}
        </Button>
      </div>
      {error && (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          폴더 저장에 실패했습니다: {error}
        </p>
      )}
    </section>
  );
}
