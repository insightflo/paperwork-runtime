import { useEffect, useRef, useState } from "react";
import { BOT_CTA, FOLDER_MODE_LABELS, type FolderModeKey } from "../lib/bot-copy";
import { EndpointMobileConnectPanel } from "./EndpointMobileConnectPanel";

type DeviceTab = "macOS" | "Windows" | "mobile";

export interface EndpointBotPairingCardProps {
  botName?: string; onBotNameChange?: (value: string) => void;
  folderPath?: string; onFolderPathChange?: (value: string) => void;
  folderMode?: FolderModeKey; onFolderModeChange?: (mode: FolderModeKey) => void;
  folderPathError?: string | null;
  pairingCode?: string | null; pairingExpiresAtMs?: number | null; pairingError?: string | null;
  isIssuingCode?: boolean; onIssuePairingCode?: () => void;
}

const RELEASE_BASE = "https://github.com/insightflo/paperwork-runtime/releases/latest/download";
const RELEASES_URL = "https://github.com/insightflo/paperwork-runtime/releases";
const SH_URL = "https://raw.githubusercontent.com/insightflo/paperwork-runtime/main/scripts/install-paperwork-bot.sh";
const PS1_URL = "https://raw.githubusercontent.com/insightflo/paperwork-runtime/main/scripts/install-paperwork-bot.ps1";
const MODES: readonly FolderModeKey[] = ["ro", "rw"];
const DEVICE_TABS: ReadonlyArray<{ id: DeviceTab; label: string }> = [
  { id: "macOS", label: "macOS" }, { id: "Windows", label: "Windows" }, { id: "mobile", label: "모바일 (iOS · Android)" },
];
const DOWNLOAD_LINKS: Record<"macOS" | "Windows", ReadonlyArray<[string, string]>> = {
  macOS: [
    ["Apple Silicon (M1–M4)", `${RELEASE_BASE}/paperwork-bot-aarch64-apple-darwin.tar.gz`],
    ["Intel Mac", `${RELEASE_BASE}/paperwork-bot-x86_64-apple-darwin.tar.gz`],
    ["모든 릴리스", RELEASES_URL],
  ],
  Windows: [
    ["Windows (x64)", `${RELEASE_BASE}/paperwork-bot-x86_64-pc-windows-msvc.zip`],
    ["Windows (ARM64)", `${RELEASE_BASE}/paperwork-bot-aarch64-pc-windows-msvc.zip`],
    ["모든 릴리스", RELEASES_URL],
  ],
};

const LINK_CLS = "inline-flex h-8 items-center rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted";
const INPUT_CLS = "h-9 rounded-md border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-primary focus:ring-2 focus:ring-primary/20";
const COPY_BTN_CLS = "inline-flex h-9 shrink-0 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90";
const CMD_PRE_CLS = "min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-background p-2.5 text-xs text-foreground";
const CLIPBOARD_ERR = "클립보드를 사용할 수 없습니다. 명령을 직접 선택해 복사해 주세요.";

const quoteBash = (v: string) => (/^[A-Za-z0-9_./:+-]+$/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`);
const quoteBashFolder = (v: string) => (v.startsWith("~/") ? `~/${quoteBash(v.slice(2))}` : quoteBash(v));
const quotePowerShell = (v: string) => `'${v.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;
const buildUnixCmd = (origin: string, name: string, folder: string, code: string | null) =>
  `curl -fsSL ${SH_URL} | sh -s -- --server ${quoteBash(origin)} --name ${quoteBash(name)} --folder ${quoteBashFolder(folder)}${code ? ` --code ${quoteBash(code)}` : ""}`;
const buildWinCmd = (origin: string, name: string, folder: string, code: string | null) =>
  `$env:PAPERWORK_SERVER_URL=${quotePowerShell(origin)}; $env:PAPERWORK_BOT_NAME=${quotePowerShell(name)}; $env:PAPERWORK_BOT_FOLDER=${quotePowerShell(folder)}${code ? `; $env:PAPERWORK_PAIR_CODE=${quotePowerShell(code)}` : ""}; irm ${PS1_URL} | iex`;
const buildDeepLink = (origin: string, code: string) =>
  `paperwork-bot://pair?server=${encodeURIComponent(origin)}&code=${encodeURIComponent(code)}`;

function formatRemaining(expiresAtMs: number, nowMs: number) {
  const diffSec = Math.floor((expiresAtMs - nowMs) / 1000);
  return diffSec <= 0 ? "만료됨" : `${String(Math.floor(diffSec / 60)).padStart(2, "0")}:${String(diffSec % 60).padStart(2, "0")}`;
}

function useClipboardCopy(text: string) {
  const [state, setState] = useState<{ kind: "ok" | "err"; text: string; version: number } | null>(null);
  const rev = useRef({ text: "", version: 0 });
  const req = useRef(0);
  if (rev.current.text !== text) rev.current = { text, version: rev.current.version + 1 };
  const copy = async () => {
    const { version } = rev.current;
    const id = ++req.current;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(text);
      if (rev.current.version === version && req.current === id) setState({ kind: "ok", text, version });
    } catch {
      if (rev.current.version === version && req.current === id) setState({ kind: "err", text, version });
    }
  };
  const active = state && state.text === text && state.version === rev.current.version ? state.kind : null;
  return { copy, isCopied: active === "ok", hasError: active === "err" };
}

function CommandCopyRow({
  preLabel, btnLabel, command, copyState,
}: { preLabel: string; btnLabel: string; command: string; copyState: ReturnType<typeof useClipboardCopy> }) {
  return (
    <>
      <div className="flex flex-wrap items-start gap-2">
        <pre aria-label={preLabel} className={CMD_PRE_CLS}><code>{command}</code></pre>
        <button type="button" aria-label={btnLabel} onClick={copyState.copy} className={COPY_BTN_CLS}>{copyState.isCopied ? "복사됨" : "명령 복사"}</button>
      </div>
      {copyState.hasError && <p role="alert" className="text-xs text-destructive">{CLIPBOARD_ERR}</p>}
    </>
  );
}

export function EndpointBotPairingCard({
  botName, onBotNameChange, folderPath, onFolderPathChange, folderMode = "ro", onFolderModeChange,
  folderPathError = null, pairingCode = null, pairingExpiresAtMs = null, pairingError = null,
  isIssuingCode = false, onIssuePairingCode,
}: EndpointBotPairingCardProps = {}) {
  const [deviceTab, setDeviceTab] = useState<DeviceTab>("macOS");
  const [linuxOpen, setLinuxOpen] = useState(false);
  const [localName, setLocalName] = useState("");
  const [localFolder, setLocalFolder] = useState("~/Projects");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [issued, setIssued] = useState<{ code: string; name: string; folder: string; mode: FolderModeKey; ttlMs: number } | null>(null);

  useEffect(() => {
    if (!pairingExpiresAtMs || pairingExpiresAtMs <= Date.now()) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [pairingExpiresAtMs]);

  const nameValue = botName !== undefined ? botName : localName;
  const folderValue = folderPath !== undefined ? folderPath : localFolder;
  const trimmedCode = pairingCode?.trim() || null;
  const currentNowMs = Math.max(nowMs, Date.now());
  const isCodeExpired = pairingExpiresAtMs !== null && pairingExpiresAtMs <= currentNowMs;
  const latest = useRef({ name: "", folder: "", mode: folderMode, expiresAtMs: pairingExpiresAtMs });
  latest.current = { name: nameValue.trim(), folder: folderValue.trim(), mode: folderMode, expiresAtMs: pairingExpiresAtMs };

  useEffect(() => {
    if (!trimmedCode) { setIssued(null); return; }
    const { name, folder, mode, expiresAtMs } = latest.current;
    setIssued({ code: trimmedCode, name, folder, mode, ttlMs: expiresAtMs && expiresAtMs > Date.now() ? expiresAtMs - Date.now() : 600_000 });
  }, [trimmedCode]);

  const isDrifted = Boolean(
    trimmedCode && issued && issued.code === trimmedCode
    && (issued.name !== nameValue.trim() || issued.folder !== folderValue.trim() || issued.mode !== folderMode),
  );
  const progressRatio = pairingExpiresAtMs !== null
    ? Math.max(0, Math.min(1, (pairingExpiresAtMs - currentNowMs) / Math.max(1, issued?.ttlMs ?? 600_000)))
    : 0;
  const folderPlaceholder = deviceTab === "Windows" ? "C:\\Users\\me\\Projects" : "~/Projects";
  const effectiveName = nameValue.trim() || (deviceTab === "Windows" ? "my-windows" : "my-mac");
  const effectiveFolder = folderValue.trim() || "~/Projects";
  const folderArg = folderMode === "rw" ? `${effectiveFolder}:rw` : effectiveFolder;
  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3100";

  const command = deviceTab === "Windows"
    ? buildWinCmd(origin, effectiveName, folderArg, trimmedCode)
    : buildUnixCmd(origin, effectiveName, folderArg, trimmedCode);
  const linuxCommand = buildUnixCmd(origin, nameValue.trim() || "my-linux", folderArg, trimmedCode);
  const codeCopy = useClipboardCopy(trimmedCode ?? "");
  const primaryCopy = useClipboardCopy(command);
  const linuxCopy = useClipboardCopy(linuxCommand);

  const handleNameChange = (v: string) => { if (botName === undefined) setLocalName(v); onBotNameChange?.(v); };
  const handleFolderChange = (v: string) => { if (folderPath === undefined) setLocalFolder(v); onFolderPathChange?.(v); };

  return (
    <section data-testid="endpoint-pairing-card" aria-label="개인 기기 연결" className="rounded-xl border border-border bg-card p-4 text-foreground shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-balance">개인 기기 연결</h2>
          <p className="mt-1 text-sm text-pretty text-muted-foreground">앱을 설치하고 코드를 발급하면 내 컴퓨터나 모바일을 바로 연결합니다.</p>
        </div>
        <div role="group" aria-label="기기 유형 선택" className="flex flex-wrap gap-1 rounded-lg bg-muted p-1">
          {DEVICE_TABS.map((tab) => (
            <button key={tab.id} type="button" aria-label={tab.label} aria-pressed={deviceTab === tab.id} onClick={() => setDeviceTab(tab.id)}
              className={`rounded-md px-3 py-1.5 text-sm transition-colors ${deviceTab === tab.id ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}>{tab.label}</button>
          ))}
        </div>
      </div>

      {deviceTab === "mobile" ? <EndpointMobileConnectPanel origin={origin} /> : (
        <ol className="mt-4 space-y-4">
          <li className="space-y-2">
            <p className="text-xs font-semibold text-muted-foreground">1. 앱 설치</p>
            <div className="flex flex-wrap gap-2">
              {DOWNLOAD_LINKS[deviceTab].map(([label, href]) => (
                <a key={href} href={href} target="_blank" rel="noopener noreferrer" className={LINK_CLS}>{label}</a>
              ))}
            </div>
          </li>
          <li className="space-y-3 border-t border-border pt-3">
            <p className="text-xs font-semibold text-muted-foreground">2. 코드 발급</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="grid gap-1 text-sm font-medium">단말 이름<input aria-label="단말 이름" value={nameValue} placeholder={deviceTab === "Windows" ? "my-windows" : "my-mac"} onChange={(e) => handleNameChange(e.target.value)} className={INPUT_CLS} /></label>
              <label className="grid gap-1 text-sm font-medium">허용 작업 폴더<input aria-label="허용 작업 폴더" value={folderValue} placeholder={folderPlaceholder} onChange={(e) => handleFolderChange(e.target.value)} className={INPUT_CLS} /><span className="text-[11px] font-normal text-muted-foreground">예: {folderPlaceholder} 또는 /Users/me/work</span></label>
            </div>
            {onFolderModeChange && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-muted-foreground">폴더 권한</span>
                <div role="group" aria-label="페어링 폴더 권한" className="inline-flex rounded-md border border-border bg-muted/60 p-0.5">
                  {MODES.map((mode) => (
                    <button key={mode} type="button" aria-pressed={folderMode === mode} onClick={() => onFolderModeChange(mode)}
                      className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${folderMode === mode ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}>{FOLDER_MODE_LABELS[mode]}</button>
                  ))}
                </div>
              </div>
            )}
            {folderPathError && <p role="alert" className="text-xs text-destructive">{folderPathError}</p>}
            {isDrifted && (
              <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--pw-amber)]/35 bg-[var(--pw-amber-soft)] px-3 py-2 text-xs text-[var(--pw-amber)]">
                <span>입력값이 바뀌어 기존 코드와 다릅니다 — 새 코드를 발급해 주세요</span>
                {onIssuePairingCode && <button type="button" onClick={onIssuePairingCode} disabled={isIssuingCode} className="inline-flex h-7 shrink-0 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50">새 코드로 다시 발급</button>}
              </div>
            )}
            {onIssuePairingCode && (
              <div className="space-y-2.5 rounded-lg border border-border bg-muted/40 p-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <button type="button" onClick={onIssuePairingCode} disabled={isIssuingCode || Boolean(folderPathError)} className="inline-flex h-8 shrink-0 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50">
                    {isIssuingCode ? "발급 중…" : trimmedCode ? <>새 코드 발급<span className="sr-only"> (6자리 페어링)</span></> : `6자리 ${BOT_CTA.issuePairingCode}`}
                  </button>
                  {!trimmedCode && <span className="text-xs text-muted-foreground">일회용 코드로 내 기기를 안전하게 등록합니다.</span>}
                </div>
                <div aria-live="polite" aria-atomic="true">
                  {trimmedCode && (
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-baseline gap-2.5 tabular-nums">
                          <code data-pairing-code-pill className="rounded-md border border-border bg-card px-2.5 py-1 font-mono text-2xl font-bold text-foreground">{trimmedCode}</code>
                          {pairingExpiresAtMs !== null && <span className="text-xs text-muted-foreground">만료 {formatRemaining(pairingExpiresAtMs, currentNowMs)} (<time dateTime={new Date(pairingExpiresAtMs).toISOString()}>{new Date(pairingExpiresAtMs).toLocaleTimeString("ko-KR")}</time>)</span>}
                        </div>
                        <button type="button" aria-label="페어링 코드 복사" onClick={codeCopy.copy} className="inline-flex h-8 shrink-0 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground hover:bg-muted">{codeCopy.isCopied ? "복사됨" : "코드 복사"}</button>
                      </div>
                      {pairingExpiresAtMs !== null && (
                        <div role="progressbar" aria-label="페어링 코드 남은 시간" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progressRatio * 100)} className="h-1 w-full overflow-hidden rounded-full bg-border">
                          <div className="h-full origin-left bg-primary transition-transform duration-150 ease-out" style={{ transform: `scaleX(${progressRatio})` }} />
                        </div>
                      )}
                      {codeCopy.hasError && <p role="alert" className="text-xs text-destructive">클립보드를 사용할 수 없습니다. 코드를 직접 선택해 복사해 주세요.</p>}
                    </div>
                  )}
                </div>
              </div>
            )}
            {pairingError && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">페어링 코드 발급에 실패했습니다: {pairingError}</p>}
          </li>
          <li className="space-y-2.5 border-t border-border pt-3">
            <p className="text-xs font-semibold text-muted-foreground">3. 연결 확인</p>
            {trimmedCode && !isCodeExpired ? (
              <div className="flex flex-wrap items-center gap-2.5 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2.5 text-xs">
                <a href={buildDeepLink(origin, trimmedCode)} data-desktop-deep-link className="inline-flex h-9 shrink-0 items-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">데스크톱 앱으로 연결</a>
                <span className="text-pretty text-muted-foreground">앱에서 허용 폴더 접근 권한을 확인한 뒤 연결을 마칩니다.</span>
              </div>
            ) : <p className="text-xs text-muted-foreground">2단계에서 코드를 발급하면 데스크톱 앱으로 한 번에 연결할 수 있습니다.</p>}
            <details className="rounded-lg border border-border bg-muted/30 px-3 py-2">
              <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">터미널로 직접 설치</summary>
              <div className="mt-2.5 space-y-2">
                <CommandCopyRow preLabel="설치 명령" btnLabel="명령 복사" command={command} copyState={primaryCopy} />
                {deviceTab === "Windows" && <p className="text-xs text-muted-foreground">Windows PowerShell에서 실행하세요. 단일 따옴표로 안전하게 인용됩니다.</p>}
              </div>
            </details>
          </li>
        </ol>
      )}

      <div className="mt-4 border-t border-border pt-3">
        <button type="button" aria-expanded={linuxOpen} aria-controls="endpoint-linux-cli-panel" onClick={() => setLinuxOpen((open) => !open)}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
          <span>{linuxOpen ? "▾" : "▸"}</span><span>Linux (고급 · 서버 CLI)</span>
        </button>
        {linuxOpen && (
          <div id="endpoint-linux-cli-panel" className="mt-3 space-y-2.5 rounded-lg border border-border bg-muted/40 p-3">
            <p className="text-xs leading-5 text-muted-foreground">리눅스 서버·워크스테이션에서는 <code className="font-mono text-foreground">systemd --user</code> 백그라운드 워커로 등록됩니다.</p>
            <div className="flex flex-wrap gap-2">
              <a href={`${RELEASE_BASE}/paperwork-bot-x86_64-unknown-linux-gnu.tar.gz`} target="_blank" rel="noopener noreferrer" className={LINK_CLS}>Linux (x86_64) .tar.gz</a>
              <a href={RELEASES_URL} target="_blank" rel="noopener noreferrer" className={LINK_CLS}>모든 릴리스</a>
            </div>
            <CommandCopyRow preLabel="Linux 설치 명령" btnLabel="Linux 명령 복사" command={linuxCommand} copyState={linuxCopy} />
          </div>
        )}
      </div>
    </section>
  );
}
