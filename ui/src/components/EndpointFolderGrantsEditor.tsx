import { useState } from "react";
import type { EndpointFolderGrant } from "../api/endpointBots";
import { Button } from "./ui/button";

interface EndpointFolderGrantsEditorProps {
  botName: string;
  initialFolders: EndpointFolderGrant[];
  onSave: (folders: EndpointFolderGrant[]) => Promise<unknown>;
  onCancel: () => void;
}

const absolutePathPattern = /^\/|^[A-Za-z]:[\\/]/;
const windowsDrivePattern = /^[A-Za-z]:[\\/]/;

function normalizeFolderPath(raw: string, forComparison = false): string {
  const trimmed = raw.trim();
  const normalized = trimmed === "/" || /^[A-Za-z]:[\\/]$/.test(trimmed)
    ? trimmed
    : trimmed.replace(/[\\/]+$/, "");
  if (forComparison && windowsDrivePattern.test(normalized)) {
    return normalized.replace(/\\/g, "/").toLowerCase();
  }
  return normalized;
}

function pathProblem(path: string): string | null {
  if (!path) return "폴더 경로를 입력하세요.";
  if (path.startsWith("~")) return "`~` 대신 절대 경로를 입력하세요.";
  if (path.split(/[\\/]+/).includes("..")) return "`..` 없이 절대 경로를 입력하세요.";
  if (!absolutePathPattern.test(path)) return "절대 경로로 입력하세요. 예: /Users/me/Projects";
  return null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Local editable copy of one endpoint bot's folder grants; saves only through the provided callback. */
export function EndpointFolderGrantsEditor({
  botName,
  initialFolders,
  onSave,
  onCancel,
}: EndpointFolderGrantsEditorProps) {
  const [folders, setFolders] = useState<EndpointFolderGrant[]>(initialFolders);
  const [newPath, setNewPath] = useState("");
  const [newMode, setNewMode] = useState<"ro" | "rw">("ro");
  const [hint, setHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const addFolder = () => {
    const path = normalizeFolderPath(newPath);
    const compareKey = normalizeFolderPath(path, true);
    const problem = pathProblem(path)
      ?? (folders.some((folder) => normalizeFolderPath(folder.path, true) === compareKey) ? "이미 추가된 폴더입니다." : null);
    if (problem) {
      setHint(problem);
      return;
    }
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
    <section aria-label={`${botName} 허용 폴더 편집`} className="space-y-3 rounded-lg border bg-background p-3">
      <div className="space-y-1">
        <h4 className="text-sm font-semibold">허용 폴더 편집</h4>
        <p className="text-xs text-muted-foreground">`~` 또는 `..` 없이 절대 경로(`/Users/me/...` 또는 `C:\...`)만 추가할 수 있습니다.</p>
      </div>

      {folders.length > 0 ? (
        <ul aria-label="편집 중인 허용 폴더" className="space-y-2">
          {folders.map((folder, index) => (
            <li key={folder.path} className="flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 break-all text-xs">{folder.path}</code>
              <span className={folder.mode === "rw"
                ? "rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300"
                : "rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"}>
                {folder.mode === "rw" ? "읽기·쓰기 주의" : "읽기 전용"}
              </span>
              <select
                aria-label={`${folder.path} 권한`}
                value={folder.mode}
                disabled={saving}
                onChange={(event) => {
                  const mode = event.target.value === "rw" ? "rw" : "ro";
                  setFolders((current) => current.map((item, itemIndex) => (
                    itemIndex === index ? { ...item, mode } : item
                  )));
                }}
                className="h-8 rounded-md border bg-background px-2 text-xs"
              >
                <option value="ro">읽기 전용</option>
                <option value="rw">읽기·쓰기</option>
              </select>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`${folder.path} 폴더 제거`}
                disabled={saving}
                onClick={() => setFolders((current) => current.filter((_, itemIndex) => itemIndex !== index))}
              >
                제거
              </Button>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted-foreground">편집 중인 허용 폴더가 없습니다</p>}

      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          aria-label="추가할 폴더 절대 경로"
          value={newPath}
          disabled={saving}
          onChange={(event) => setNewPath(event.target.value)}
          placeholder="/Users/me/Projects"
          className="h-9 min-w-0 flex-1 rounded-md border bg-background px-3 text-sm"
        />
        <select
          aria-label="추가할 폴더 권한"
          value={newMode}
          disabled={saving}
          onChange={(event) => setNewMode(event.target.value === "rw" ? "rw" : "ro")}
          className="h-9 rounded-md border bg-background px-2 text-sm"
        >
          <option value="ro">읽기 전용</option>
          <option value="rw">읽기·쓰기</option>
        </select>
        <Button type="button" variant="outline" aria-label="폴더 추가" disabled={saving} onClick={addFolder}>
          폴더 추가
        </Button>
      </div>
      {hint && <p role="alert" className="text-sm text-amber-700 dark:text-amber-300">{hint}</p>}
      {hasWriteGrant && (
        <p role="status" className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          읽기·쓰기(rw) 권한이 켜진 폴더는 로컬 파일이 수정·삭제될 수 있습니다. 꼭 필요한 작업 폴더에만 허용하세요.
        </p>
      )}

      <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
        <Button type="button" variant="outline" aria-label="폴더 편집 취소" disabled={saving} onClick={onCancel}>
          편집 취소
        </Button>
        <Button type="button" aria-label="폴더 저장" disabled={saving} onClick={() => void save()}>
          {saving ? "저장 중…" : "폴더 저장"}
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
