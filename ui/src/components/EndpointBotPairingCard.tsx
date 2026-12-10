import { useEffect, useRef, useState } from "react";
import { EndpointMobileConnectPanel } from "./EndpointMobileConnectPanel";

type DeviceTab = "macOS" | "Windows" | "mobile";

export interface EndpointBotPairingCardProps {
  botName?: string;
  onBotNameChange?: (value: string) => void;
  folderPath?: string;
  onFolderPathChange?: (value: string) => void;
  folderMode?: "ro" | "rw";
  pairingCode?: string | null;
  pairingExpiresAtMs?: number | null;
  isIssuingCode?: boolean;
  onIssuePairingCode?: () => void;
}

const RELEASE_BASE = "https://github.com/insightflo/paperwork-runtime/releases/latest/download";
const RELEASES_URL = "https://github.com/insightflo/paperwork-runtime/releases";
const SH_INSTALLER_URL = "https://raw.githubusercontent.com/insightflo/paperwork-runtime/main/scripts/install-paperwork-bot.sh";
const PS1_INSTALLER_URL = "https://raw.githubusercontent.com/insightflo/paperwork-runtime/main/scripts/install-paperwork-bot.ps1";

const DEVICE_TABS: ReadonlyArray<{ id: DeviceTab; label: string }> = [
  { id: "macOS", label: "macOS" },
  { id: "Windows", label: "Windows" },
  { id: "mobile", label: "모바일 (iOS · Android)" },
];

const DOWNLOAD_LINKS: Record<"macOS" | "Windows", ReadonlyArray<{ label: string; href: string }>> = {
  macOS: [
    { label: "Apple Silicon (M1–M4)", href: `${RELEASE_BASE}/paperwork-bot-aarch64-apple-darwin.tar.gz` },
    { label: "Intel Mac", href: `${RELEASE_BASE}/paperwork-bot-x86_64-apple-darwin.tar.gz` },
    { label: "모든 릴리스", href: RELEASES_URL },
  ],
  Windows: [
    { label: "Windows (x64)", href: `${RELEASE_BASE}/paperwork-bot-x86_64-pc-windows-msvc.zip` },
    { label: "Windows (ARM64)", href: `${RELEASE_BASE}/paperwork-bot-aarch64-pc-windows-msvc.zip` },
    { label: "모든 릴리스", href: RELEASES_URL },
  ],
};

const LINK_CLASS =
  "inline-flex h-8 items-center rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted";

function quoteBash(value: string) {
  return /^[A-Za-z0-9_./:+-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

function quoteBashFolder(value: string) {
  return value.startsWith("~/") ? `~/${quoteBash(value.slice(2))}` : quoteBash(value);
}

function quotePowerShell(value: string) {
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;
}

function buildUnixCommand(origin: string, name: string, folderArg: string, code: string | null) {
  const codePart = code ? ` --code ${quoteBash(code)}` : "";
  return `curl -fsSL ${SH_INSTALLER_URL} | sh -s -- --server ${quoteBash(origin)} --name ${quoteBash(name)} --folder ${quoteBashFolder(folderArg)}${codePart}`;
}

function buildWindowsCommand(origin: string, name: string, folderArg: string, code: string | null) {
  const codePart = code ? `; $env:PAPERWORK_PAIR_CODE=${quotePowerShell(code)}` : "";
  return `$env:PAPERWORK_SERVER_URL=${quotePowerShell(origin)}; $env:PAPERWORK_BOT_NAME=${quotePowerShell(name)}; $env:PAPERWORK_BOT_FOLDER=${quotePowerShell(folderArg)}${codePart}; irm ${PS1_INSTALLER_URL} | iex`;
}

function buildDesktopDeepLink(origin: string, code: string): string {
  return `paperwork-bot://pair?server=${encodeURIComponent(origin)}&code=${encodeURIComponent(code)}`;
}

function formatRemaining(expiresAtMs: number, nowMs: number) {
  const diffSec = Math.floor((expiresAtMs - nowMs) / 1000);
  if (diffSec <= 0) return "만료됨";
  return `${String(Math.floor(diffSec / 60)).padStart(2, "0")}:${String(diffSec % 60).padStart(2, "0")}`;
}

function useClipboardCopy(text: string) {
  const [copied, setCopied] = useState<{ text: string; version: number } | null>(null);
  const [copyError, setCopyError] = useState<{ text: string; version: number } | null>(null);
  const revision = useRef({ text: "", version: 0 });
  const attempt = useRef(0);
  if (revision.current.text !== text) revision.current = { text, version: revision.current.version + 1 };

  const copy = async () => {
    const version = revision.current.version;
    const request = ++attempt.current;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(text);
      if (revision.current.version === version && attempt.current === request) { setCopied({ text, version }); setCopyError(null); }
    } catch {
      if (revision.current.version === version && attempt.current === request) { setCopyError({ text, version }); setCopied(null); }
    }
  };
  return {
    copy,
    isCopied: copied?.text === text && copied.version === revision.current.version,
    hasError: copyError?.text === text && copyError.version === revision.current.version,
  };
}

export function EndpointBotPairingCard({
  botName,
  onBotNameChange,
  folderPath,
  onFolderPathChange,
  folderMode = "ro",
  pairingCode = null,
  pairingExpiresAtMs = null,
  isIssuingCode = false,
  onIssuePairingCode,
}: EndpointBotPairingCardProps = {}) {
  const [deviceTab, setDeviceTab] = useState<DeviceTab>("macOS");
  const [linuxOpen, setLinuxOpen] = useState(false);
  const [localName, setLocalName] = useState("");
  const [localFolder, setLocalFolder] = useState("~/Projects");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [issuedSnapshot, setIssuedSnapshot] = useState<{ code: string; name: string; folder: string } | null>(null);

  useEffect(() => {
    if (!pairingExpiresAtMs || pairingExpiresAtMs <= Date.now()) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [pairingExpiresAtMs]);

  const controlledName = botName !== undefined;
  const controlledFolder = folderPath !== undefined;
  const nameValue = controlledName ? botName : localName;
  const folderValue = controlledFolder ? folderPath : localFolder;
  const trimmedCode = pairingCode?.trim() || null;
  const isCodeExpired = pairingExpiresAtMs !== null && pairingExpiresAtMs <= nowMs;
  const latestInputs = useRef({ name: "", folder: "" });
  latestInputs.current = { name: nameValue.trim(), folder: folderValue.trim() };

  useEffect(() => {
    if (!trimmedCode) { setIssuedSnapshot(null); return; }
    setIssuedSnapshot({ code: trimmedCode, name: latestInputs.current.name, folder: latestInputs.current.folder });
  }, [trimmedCode]);

  const isDrifted = Boolean(
    trimmedCode && issuedSnapshot && issuedSnapshot.code === trimmedCode
    && (issuedSnapshot.name !== nameValue.trim() || issuedSnapshot.folder !== folderValue.trim()),
  );
  const folderPlaceholder = deviceTab === "Windows" ? "C:\\Users\\me\\Projects" : "~/Projects";

  const effectiveDesktopName = nameValue.trim() || (deviceTab === "Windows" ? "my-windows" : "my-mac");
  const effectiveLinuxName = nameValue.trim() || "my-linux";
  const effectiveFolder = folderValue.trim() || "~/Projects";
  const folderArg = folderMode === "rw" ? `${effectiveFolder}:rw` : effectiveFolder;
  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3100";

  const command = deviceTab === "Windows"
    ? buildWindowsCommand(origin, effectiveDesktopName, folderArg, trimmedCode)
    : buildUnixCommand(origin, effectiveDesktopName, folderArg, trimmedCode);
  const linuxCommand = buildUnixCommand(origin, effectiveLinuxName, folderArg, trimmedCode);
  const primaryCopy = useClipboardCopy(command);
  const linuxCopy = useClipboardCopy(linuxCommand);

  const handleNameChange = (value: string) => { if (!controlledName) setLocalName(value); onBotNameChange?.(value); };
  const handleFolderChange = (value: string) => { if (!controlledFolder) setLocalFolder(value); onFolderPathChange?.(value); };

  return (
    <section aria-label="개인 단말 봇 설치 · 연결" className="rounded-xl border border-border bg-card p-4 text-foreground shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">개인 단말 봇 설치 · 연결 (Rust 네이티브)</h2>
          <p className="mt-1 text-sm text-muted-foreground">기기 유형을 고른 뒤 프리빌드 설치기 또는 모바일 컨트롤러로 바로 연결하세요.</p>
        </div>
        <div role="group" aria-label="기기 유형 선택" className="flex flex-wrap gap-1 rounded-lg bg-muted p-1">
          {DEVICE_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              aria-label={tab.label}
              aria-pressed={deviceTab === tab.id}
              onClick={() => setDeviceTab(tab.id)}
              className={`rounded-md px-3 py-1.5 text-sm transition-colors ${deviceTab === tab.id ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {deviceTab === "mobile" ? (
        <EndpointMobileConnectPanel origin={origin} />
      ) : (
        <div className="mt-4 space-y-4">
          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">1단계 · 프리빌드 다운로드</p>
            <div className="flex flex-wrap gap-2">
              {DOWNLOAD_LINKS[deviceTab].map((link) => (
                <a key={link.href} href={link.href} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
                  {link.label}
                </a>
              ))}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-sm font-medium">
              단말 이름
              <input aria-label="단말 이름" value={nameValue} placeholder={deviceTab === "Windows" ? "my-windows" : "my-mac"} onChange={(event) => handleNameChange(event.target.value)} className="h-9 rounded-md border border-border bg-background px-3 text-foreground placeholder:text-muted-foreground" />
            </label>
            <label className="grid gap-1 text-sm font-medium">
              허용 작업 폴더
              <input aria-label="허용 작업 폴더" value={folderValue} placeholder={folderPlaceholder} onChange={(event) => handleFolderChange(event.target.value)} className="h-9 rounded-md border border-border bg-background px-3 text-foreground placeholder:text-muted-foreground" />
              <span className="text-[11px] font-normal text-muted-foreground">예: {folderPlaceholder}</span>
            </label>
          </div>

          {isDrifted && (
            <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
              <span>입력값이 바뀌어 기존 코드와 다릅니다 — 새 코드를 발급해 주세요</span>
              {onIssuePairingCode && (
                <button type="button" onClick={onIssuePairingCode} disabled={isIssuingCode} className="inline-flex h-7 shrink-0 items-center rounded-md border border-amber-500/40 bg-background px-2.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50">
                  새 코드 발급
                </button>
              )}
            </div>
          )}

          {onIssuePairingCode && (
            <div className="flex flex-wrap items-center gap-2.5 rounded-lg border border-border bg-muted/40 px-3 py-2.5">
              <button type="button" onClick={onIssuePairingCode} disabled={isIssuingCode} className="inline-flex h-8 shrink-0 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">
                {isIssuingCode ? "발급 중…" : trimmedCode ? "새 코드 발급" : "페어링 코드 발급"}
              </button>
              {trimmedCode ? (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span data-pairing-code-pill className="rounded-md border border-border bg-background px-2 py-0.5 font-mono font-semibold tracking-widest text-foreground">{trimmedCode}</span>
                  {pairingExpiresAtMs !== null && <span className="tabular-nums text-muted-foreground">만료 {formatRemaining(pairingExpiresAtMs, nowMs)}</span>}
                  <span className="text-muted-foreground">아래 명령에 코드가 자동 포함되었습니다.</span>
                </div>
              ) : (
                <span className="text-xs text-muted-foreground">2단계 · 코드를 발급하면 아래 설치 명령에 자동으로 포함됩니다.</span>
              )}
            </div>
          )}

          {trimmedCode && !isCodeExpired && (
            <div className="flex flex-wrap items-center gap-2.5 rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-xs">
              <a
                href={buildDesktopDeepLink(origin, trimmedCode)}
                data-desktop-deep-link
                className="inline-flex h-8 shrink-0 items-center rounded-md bg-primary px-3 font-medium text-primary-foreground transition-colors hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                데스크톱 앱으로 연결
              </a>
              <span className="text-muted-foreground">연결 전 데스크톱 앱에서 허용 폴더 접근 권한을 확인합니다.</span>
            </div>
          )}

          <div className="flex flex-wrap items-start gap-2">
            <pre aria-label="설치 명령" className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-muted p-3 text-xs text-foreground"><code>{command}</code></pre>
            <button type="button" aria-label="명령 복사" onClick={primaryCopy.copy} className="inline-flex h-9 shrink-0 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90">
              {primaryCopy.isCopied ? "복사됨" : "명령 복사"}
            </button>
          </div>
          {deviceTab === "Windows" && <p className="text-xs text-muted-foreground">Windows PowerShell에서 실행하세요. 단일 따옴표로 안전하게 인용됩니다.</p>}
          {primaryCopy.hasError && <p role="alert" className="text-sm text-destructive">클립보드를 사용할 수 없습니다. 명령을 직접 선택해 복사해 주세요.</p>}
        </div>
      )}

      <div className="mt-4 border-t border-border pt-3">
        <button type="button" aria-expanded={linuxOpen} aria-controls="endpoint-linux-cli-panel" onClick={() => setLinuxOpen((open) => !open)} className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
          <span>{linuxOpen ? "▾" : "▸"}</span>
          <span>Linux (고급 · 서버 CLI)</span>
        </button>
        {linuxOpen && (
          <div id="endpoint-linux-cli-panel" className="mt-3 space-y-2.5 rounded-lg border border-border bg-muted/40 p-3">
            <p className="text-xs leading-5 text-muted-foreground">
              리눅스 서버·워크스테이션에서는 <code className="font-mono text-foreground">systemd --user</code> 백그라운드 워커로 등록됩니다.
            </p>
            <div className="flex flex-wrap gap-2">
              <a href={`${RELEASE_BASE}/paperwork-bot-x86_64-unknown-linux-gnu.tar.gz`} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>Linux (x86_64) .tar.gz</a>
              <a href={RELEASES_URL} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>모든 릴리스</a>
            </div>
            <div className="flex flex-wrap items-start gap-2">
              <pre aria-label="Linux 설치 명령" className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-background p-2.5 text-xs text-foreground"><code>{linuxCommand}</code></pre>
              <button type="button" aria-label="Linux 명령 복사" onClick={linuxCopy.copy} className="inline-flex h-9 shrink-0 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90">
                {linuxCopy.isCopied ? "복사됨" : "명령 복사"}
              </button>
            </div>
            {linuxCopy.hasError && <p role="alert" className="text-xs text-destructive">클립보드를 사용할 수 없습니다. 명령을 직접 선택해 복사해 주세요.</p>}
          </div>
        )}
      </div>
    </section>
  );
}
