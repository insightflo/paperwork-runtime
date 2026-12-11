import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { endpointBotsApi, type EndpointFolderGrant } from "../api/endpointBots";
import { BOT_EMPTY_COPY, FOLDER_MODE_LABELS, LOCAL_TASK_PRESETS } from "../lib/bot-copy";

/** Endpoint bot target shown in the local task card. */
export interface EndpointLocalTaskTarget {
  deviceId: string; botName: string; online: boolean;
  allowedFolders?: EndpointFolderGrant[]; // granted folders → quick-select chips
}

/** Payload passed to `onDispatch`; matches `EnqueueLocalTaskInput` for the supported kinds. */
export interface EndpointLocalTaskInput { kind: "list_dir" | "read_file" | "shell_exec"; targetPath: string; command?: string }

/** Result of `onDispatch`; extra fields (from a `LocalTaskRecord`) seed the live feed. */
export interface EndpointLocalTaskDispatchResult {
  taskId: string; companyId?: string; status?: "pending" | "completed" | "failed"; output?: string; error?: string;
}

export interface EndpointLocalTaskCardProps {
  endpoints: Array<EndpointLocalTaskTarget>; // only online ones are selectable
  onDispatch: (deviceId: string, input: EndpointLocalTaskInput) => Promise<EndpointLocalTaskDispatchResult | void>;
  submitting?: boolean; // when omitted, the card tracks its own pending state
}

/** DOM event the device ledger fires for "작업 실행"; also scrolls/focuses this card. */
export const ENDPOINT_TASK_TARGET_EVENT = "paperwork:endpoint-task-target";
export const ENDPOINT_LOCAL_TASK_CARD_ID = "endpoint-local-task-card";
type RunStatus = "queued" | "running" | "completed" | "failed" | "stopped";
type TaskKind = EndpointLocalTaskInput["kind"];
interface LocalTaskRun {
  taskId: string; deviceId: string; botName: string; kind: TaskKind; targetPath: string;
  startedAtMs: number; finishedAtMs?: number; status: RunStatus; companyId?: string; preview?: string;
}

const MAX_RUNS = 5, POLL_MS = 3000;
const TASK_PRESETS: ReadonlyArray<{ label: string; kind: TaskKind; targetPath: string; command?: string }> = [
  { label: "상태 확인", kind: "shell_exec", targetPath: "~/Projects", command: "git status --short" },
  { label: "폴더 목록", kind: "list_dir", targetPath: "~/Projects" },
  { label: "README 요약", kind: "read_file", targetPath: "~/Projects/README.md" },
];
const KIND_ORDER = ["list_dir", "read_file", "shell_exec"] as const;
const STATUS_LABEL: Record<RunStatus, string> = { queued: "대기 중", running: "실행 중", completed: "완료", failed: "실패", stopped: "추적 중단" };
const MUTED_TONE = "border-border text-muted-foreground";
const STATUS_TONE: Record<RunStatus, string> = {
  queued: MUTED_TONE, running: "border-primary/40 bg-primary/10 text-foreground", stopped: MUTED_TONE,
  completed: "border-emerald-600/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  failed: "border-destructive/40 bg-destructive/10 text-destructive",
};

const inputClass = "h-9 rounded-md border border-border bg-background px-3 text-foreground";
const buttonClass = "inline-flex h-9 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50";
const miniButtonClass = "inline-flex h-7 items-center rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground hover:bg-muted";

/** Client-side guard: non-empty path, no `..` traversal, command required for shell_exec. */
function validate(kind: TaskKind, targetPath: string, command: string): string | null {
  const trimmedPath = targetPath.trim();
  if (!trimmedPath) return "대상 경로를 입력하세요.";
  if (trimmedPath.split(/[\\/]+/).includes("..")) return "상위 폴더로 올라가는 경로(..)는 허용되지 않습니다.";
  if (kind === "shell_exec" && !command.trim()) return "실행할 명령을 입력하세요.";
  return null;
}
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return total < 60 ? `${total}초` : `${Math.floor(total / 60)}분 ${String(total % 60).padStart(2, "0")}초`;
}
const isActive = (run: LocalTaskRun) => run.status === "queued" || run.status === "running";

export function EndpointLocalTaskCard({ endpoints, onDispatch, submitting }: EndpointLocalTaskCardProps) {
  const onlineEndpoints = useMemo(() => endpoints.filter((endpoint) => endpoint.online), [endpoints]);
  const [deviceId, setDeviceId] = useState("");
  const [kind, setKind] = useState<TaskKind>("list_dir");
  const [targetPath, setTargetPath] = useState("");
  const [command, setCommand] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [dispatchError, setDispatchError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [runs, setRuns] = useState<LocalTaskRun[]>([]);
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [feedNote, setFeedNote] = useState<{ alert: boolean; text: string } | null>(null);
  const [copiedTaskId, setCopiedTaskId] = useState<string | null>(null);
  const [eventFolders, setEventFolders] = useState<Record<string, EndpointFolderGrant[]>>({});
  const runsRef = useRef(runs);
  runsRef.current = runs;
  const hasActive = runs.some(isActive);

  // 선택한 봇이 목록에서 사라지면 첫 온라인 봇(없으면 첫 봇)으로 맞춘다.
  useEffect(() => {
    if (!endpoints.some((endpoint) => endpoint.deviceId === deviceId)) setDeviceId(onlineEndpoints[0]?.deviceId ?? endpoints[0]?.deviceId ?? "");
  }, [endpoints, onlineEndpoints, deviceId]);

  // 단말 장부의 "작업 실행" 이벤트로 대상 봇을 맞추고 허용 폴더를 받는다.
  useEffect(() => {
    const onTarget = (event: Event) => {
      const { deviceId: target, allowedFolders } = (event as CustomEvent<{ deviceId?: string; allowedFolders?: EndpointFolderGrant[] }>).detail ?? {};
      if (!target) return;
      setDeviceId(target);
      if (allowedFolders) setEventFolders((prev) => ({ ...prev, [target]: allowedFolders }));
    };
    window.addEventListener(ENDPOINT_TASK_TARGET_EVENT, onTarget);
    return () => window.removeEventListener(ENDPOINT_TASK_TARGET_EVENT, onTarget);
  }, []);

  // 진행 중인 작업이 있는 동안 경과 시간 갱신 + 기존 감사 기록 API(listAudit)로 완료/실패 상태 반영.
  useEffect(() => {
    if (!hasActive) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const poll = async () => {
      const targets = new Map<string, { companyId: string; deviceId: string }>();
      for (const run of runsRef.current) if (isActive(run) && run.companyId) targets.set(`${run.companyId}|${run.deviceId}`, { companyId: run.companyId, deviceId: run.deviceId });
      for (const target of targets.values()) {
        try {
          const audit = await endpointBotsApi.listAudit(target.companyId, { deviceId: target.deviceId, limit: 20 });
          setFeedNote(null);
          setRuns((prev) => prev.map((run) => {
            if (!isActive(run) || run.deviceId !== target.deviceId || run.companyId !== target.companyId) return run;
            const done = audit.items.find((item) => item.taskId === run.taskId && item.outcome !== "enqueued");
            if (!done) return run.status === "queued" ? { ...run, status: "running" } : run;
            return { ...run, status: done.outcome === "completed" ? "completed" : "failed", finishedAtMs: Date.now(), preview: run.preview ?? done.summary };
          }));
        } catch (error) {
          setFeedNote({ alert: false, text: `상태를 새로 불러오지 못했습니다: ${errorMessage(error)}` });
        }
      }
    };
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => { clearInterval(tick); clearInterval(timer); };
  }, [hasActive]);

  const selectedEndpoint = endpoints.find((endpoint) => endpoint.deviceId === deviceId) ?? null;
  const isOfflineSelected = Boolean(selectedEndpoint && !selectedEndpoint.online);
  const isSubmitting = submitting ?? busy;
  const canSubmit = Boolean(selectedEndpoint?.online) && !isSubmitting;
  const folders = selectedEndpoint?.allowedFolders ?? eventFolders[deviceId] ?? [];

  function applyPreset(preset: (typeof TASK_PRESETS)[number]) {
    setKind(preset.kind); setTargetPath(preset.targetPath); setCommand(preset.command ?? "");
    setValidationError(null); setDispatchError(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedEndpoint || !selectedEndpoint.online || !canSubmit) return;
    const error = validate(kind, targetPath, command);
    setValidationError(error); setDispatchError(null);
    if (error) return;
    setBusy(true);
    try {
      const input: EndpointLocalTaskInput = { kind, targetPath: targetPath.trim() };
      if (kind === "shell_exec") input.command = command.trim();
      const result = await onDispatch(selectedEndpoint.deviceId, input);
      if (result && typeof result === "object" && "taskId" in result && result.taskId) {
        const startedAtMs = Date.now();
        const status: RunStatus = result.status === "completed" || result.status === "failed" ? result.status : "queued";
        const run: LocalTaskRun = {
          taskId: result.taskId, deviceId: selectedEndpoint.deviceId, botName: selectedEndpoint.botName, kind, targetPath: input.targetPath,
          startedAtMs, status, companyId: result.companyId, finishedAtMs: status === "queued" ? undefined : startedAtMs, preview: result.output ?? result.error,
        };
        setRuns((prev) => [run, ...prev.filter((item) => item.taskId !== run.taskId)].slice(0, MAX_RUNS));
        setOpenTaskId(run.taskId); setNow(startedAtMs);
      }
    } catch (error) {
      setDispatchError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function copyResult(run: LocalTaskRun) {
    setFeedNote(null);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(run.preview ?? "");
      setCopiedTaskId(run.taskId);
    } catch {
      setCopiedTaskId(null);
      setFeedNote({ alert: true, text: "클립보드를 사용할 수 없습니다. 결과를 직접 선택해 복사해 주세요." });
    }
  }

  return (
    <section id={ENDPOINT_LOCAL_TASK_CARD_ID} tabIndex={-1} aria-label="로컬 작업 접수" className="space-y-3 rounded-xl border border-border bg-card p-4 text-foreground focus:outline-none">
      <h2 className="text-base font-semibold">로컬 작업 접수</h2>
      <p className="text-sm text-muted-foreground">온라인 상태인 개인 단말 봇에 폴더 목록 조회, 파일 읽기, 로컬 명령 실행 작업을 보냅니다.</p>
      <div role="group" aria-label="빠른 작업 프리셋" className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">빠른 프리셋</span>
        {TASK_PRESETS.map((preset) => (
          <button key={preset.label} type="button" onClick={() => applyPreset(preset)}
            className="inline-flex h-7 items-center rounded-full border border-border bg-muted/50 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted">{preset.label}</button>
        ))}
      </div>

      <form onSubmit={handleSubmit} noValidate className="grid gap-3">
        <label className="grid gap-1 text-sm font-medium">
          대상 봇
          <select aria-label="작업을 보낼 봇" value={deviceId} onChange={(event) => setDeviceId(event.target.value)} className={inputClass} disabled={endpoints.length === 0}>
            {endpoints.map((endpoint) => <option key={endpoint.deviceId} value={endpoint.deviceId}>{endpoint.botName} {endpoint.online ? "· 온라인" : "· 오프라인"}</option>)}
          </select>
        </label>
        {onlineEndpoints.length === 0 && <p role="status" className="text-sm text-muted-foreground">온라인 상태인 개인 단말 봇이 없습니다</p>}
        {isOfflineSelected && (
          <p role="status" className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">단말이 오프라인 상태라 작업을 보낼 수 없습니다</p>
        )}
        <label className="grid gap-1 text-sm font-medium">
          작업 종류
          <select aria-label="로컬 작업 종류" value={kind} onChange={(event) => setKind(event.target.value as TaskKind)} className={inputClass}>
            {KIND_ORDER.map((value) => <option key={value} value={value}>{LOCAL_TASK_PRESETS[value].label}</option>)}
          </select>
          <span className="text-xs font-normal text-muted-foreground">{LOCAL_TASK_PRESETS[kind].description}</span>
        </label>
        <label className="grid gap-1 text-sm font-medium">
          대상 경로
          <input aria-label="대상 경로" value={targetPath} onChange={(event) => setTargetPath(event.target.value)} className={inputClass} placeholder="~/Projects" />
        </label>
        {folders.length > 0 && (
          <div role="group" aria-label="허용된 폴더 빠른 선택" className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">허용된 폴더</span>
            {folders.map((folder) => (
              <button key={folder.path} type="button" aria-label={`허용 폴더 ${folder.path} 선택`} aria-pressed={targetPath === folder.path} onClick={() => { setTargetPath(folder.path); setValidationError(null); }}
                className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-full border border-border bg-muted/50 px-2.5 text-xs text-foreground hover:bg-muted aria-pressed:border-primary/40 aria-pressed:bg-primary/10">
                <code className="truncate font-mono">{folder.path}</code>
                <span className="text-muted-foreground">{FOLDER_MODE_LABELS[folder.mode]}</span>
              </button>
            ))}
          </div>
        )}
        {kind === "shell_exec" && (
          <label className="grid gap-1 text-sm font-medium">
            실행할 명령
            <input aria-label="실행할 명령" value={command} onChange={(event) => setCommand(event.target.value)} className={inputClass} placeholder="git status" />
          </label>
        )}
        {validationError && <p role="alert" className="text-sm text-destructive">{validationError}</p>}
        {dispatchError && <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">작업 접수에 실패했습니다: {dispatchError}</p>}
        <button type="submit" disabled={!canSubmit} className={buttonClass}>{isSubmitting ? "접수 중…" : "로컬 작업 접수"}</button>
      </form>

      <div aria-label="실시간 실행 피드" role="region" className="space-y-1.5 border-t border-border pt-3">
        <h3 className="text-sm font-semibold">실시간 실행 피드 <span className="text-xs font-normal tabular-nums text-muted-foreground">최근 {runs.length}/{MAX_RUNS}건</span></h3>
        {runs.length === 0 && <p className="text-xs text-muted-foreground">{BOT_EMPTY_COPY.localTasks}</p>}
        {feedNote && <p role={feedNote.alert ? "alert" : "status"} className={`text-xs ${feedNote.alert ? "text-destructive" : "text-muted-foreground"}`}>{feedNote.text}</p>}
        <ul className="divide-y divide-border border-y border-border">
          {runs.map((run) => {
            const open = openTaskId === run.taskId;
            return (
              <li key={run.taskId} className="py-1.5">
                <button type="button" aria-expanded={open} onClick={() => setOpenTaskId(open ? null : run.taskId)} className="flex min-h-9 w-full flex-wrap items-center justify-between gap-2 text-left text-sm">
                  <span className="min-w-0 break-words font-medium">{LOCAL_TASK_PRESETS[run.kind].label} · {run.botName}</span>
                  <span className="flex items-center gap-2">
                    <span className={`inline-flex h-6 items-center rounded-full border px-2 text-xs font-medium ${STATUS_TONE[run.status]}`}>{STATUS_LABEL[run.status]}</span>
                    <span className="font-mono text-xs tabular-nums text-muted-foreground">{formatElapsed((run.finishedAtMs ?? now) - run.startedAtMs)}</span>
                  </span>
                </button>
                {open && (
                  <div className="mt-1.5 space-y-1.5 text-xs">
                    <p className="text-muted-foreground">작업 ID: <code className="font-mono text-foreground">{run.taskId}</code> · <code className="break-all font-mono text-foreground">{run.targetPath}</code></p>
                    {run.preview
                      ? <pre aria-label="실행 결과 미리보기" className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-2 font-mono text-[11px] text-foreground">{run.preview}</pre>
                      : <p className="text-muted-foreground">{isActive(run) ? "단말에서 결과가 도착하면 여기에 표시됩니다." : "표시할 결과가 없습니다."}</p>}
                    <div className="flex flex-wrap gap-1.5">
                      {run.preview && <button type="button" onClick={() => void copyResult(run)} className={miniButtonClass}>{copiedTaskId === run.taskId ? "복사됨" : "결과 복사"}</button>}
                      {isActive(run) && (
                        <button type="button" title="화면 추적만 중단합니다. 이미 단말에 전달된 작업은 취소되지 않습니다." className={miniButtonClass}
                          onClick={() => setRuns((prev) => prev.map((item) => (item.taskId === run.taskId ? { ...item, status: "stopped", finishedAtMs: Date.now() } : item)))}>취소</button>
                      )}
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
