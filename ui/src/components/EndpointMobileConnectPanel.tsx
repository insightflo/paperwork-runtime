import { useMemo, useRef, useState } from "react";
import { renderQrSvgPath } from "../lib/qr-svg";

export interface EndpointMobileConnectPanelProps {
  origin: string;
}

function isLocalOrigin(origin: string): boolean {
  try { const { hostname } = new URL(origin); return hostname === "localhost" || hostname === "127.0.0.1"; }
  catch { return false; }
}

const MOBILE_QUICK_LINKS: ReadonlyArray<{ label: string; href: string }> = [
  { label: "오너 승인함", href: "/approvals" },
  { label: "미션 현황", href: "/missions" },
];

export function EndpointMobileConnectPanel({ origin }: EndpointMobileConnectPanelProps) {
  const [copied, setCopied] = useState<{ text: string; version: number } | null>(null);
  const [copyError, setCopyError] = useState<{ text: string; version: number } | null>(null);
  const revision = useRef({ text: "", version: 0 });
  const attempt = useRef(0);

  if (revision.current.text !== origin) revision.current = { text: origin, version: revision.current.version + 1 };

  const qr = useMemo(() => {
    try {
      return renderQrSvgPath(origin);
    } catch {
      return null;
    }
  }, [origin]);

  const copyOrigin = async () => {
    const version = revision.current.version;
    const request = ++attempt.current;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(origin);
      if (revision.current.version === version && attempt.current === request) {
        setCopied({ text: origin, version });
        setCopyError(null);
      }
    } catch {
      if (revision.current.version === version && attempt.current === request) {
        setCopyError({ text: origin, version });
        setCopied(null);
      }
    }
  };

  const isCopied = copied?.text === origin && copied.version === revision.current.version;
  const hasCopyError = copyError?.text === origin && copyError.version === revision.current.version;
  const localOrigin = isLocalOrigin(origin);
  const httpsOrigin = origin.startsWith("https://");

  return (
    <div className="mt-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/50 px-3.5 py-3 text-sm leading-6 text-foreground">
        <span>
          모바일 기기는 로컬 폴더·CLI 실행기가 아니라 <strong className="font-semibold">모바일 컨트롤러(알림 · 오너 승인 · 미션/채팅 지시)</strong>로 연결합니다.
        </span>
        <nav aria-label="모바일 빠른 이동" className="flex flex-wrap gap-1.5">
          {MOBILE_QUICK_LINKS.map((link) => (
            <a key={link.href} href={link.href} className="inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted">
              {link.label}
            </a>
          ))}
        </nav>
      </div>

      <div className="grid gap-4 sm:grid-cols-[auto_1fr] sm:items-start">
        <div className="flex flex-col items-center gap-2 rounded-xl border border-border bg-background p-3">
          {qr ? (
            <svg role="img" aria-label="모바일 접속 QR 코드" viewBox={`0 0 ${qr.viewBoxSize} ${qr.viewBoxSize}`} className="h-36 w-36 text-foreground" shapeRendering="crispEdges">
              <path d={qr.path} fill="currentColor" />
            </svg>
          ) : (
            <p className="flex h-36 w-36 items-center justify-center text-center text-xs text-muted-foreground">
              아래 서버 주소를 직접 복사해 모바일 브라우저에서 열어 주세요.
            </p>
          )}
          <span className="text-[11px] font-medium text-muted-foreground">카메라로 스캔해 바로 접속</span>
        </div>

        <div className="min-w-0 space-y-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="rounded-lg border border-border bg-card p-3">
              <h3 className="text-xs font-semibold uppercase tracking-[0.08em] text-foreground">iOS (Safari)</h3>
              <ol className="mt-1.5 space-y-1 text-xs leading-5 text-muted-foreground">
                <li>1. 위 QR 코드를 스캔해 Safari로 엽니다.</li>
                <li>2. 공유 버튼 → 홈 화면에 추가를 선택합니다.</li>
              </ol>
            </div>
            <div className="rounded-lg border border-border bg-card p-3">
              <h3 className="text-xs font-semibold uppercase tracking-[0.08em] text-foreground">Android (Chrome)</h3>
              <ol className="mt-1.5 space-y-1 text-xs leading-5 text-muted-foreground">
                <li>1. 위 QR 코드를 스캔해 Chrome으로 엽니다.</li>
                <li>2. 메뉴(⋮) → 앱 설치 또는 홈 화면에 추가를 선택합니다.</li>
              </ol>
            </div>
          </div>

          <ul aria-label="QR 연결 준비 체크리스트" className="grid gap-1 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            <li className="flex items-center justify-between gap-2">
              <span>접속 주소 · HTTPS/LAN 확인</span>
              <span className={localOrigin ? "font-medium text-amber-800 dark:text-amber-300" : "font-medium text-emerald-700 dark:text-emerald-300"}>
                {localOrigin ? "LAN IP/HTTPS 필요" : httpsOrigin ? "HTTPS 준비됨" : "LAN 접속 가능"}
              </span>
            </li>
            <li className="flex items-center justify-between gap-2">
              <span>Safari · Chrome PWA 홈 화면 추가</span>
              <span className="font-medium text-foreground">지원됨</span>
            </li>
          </ul>

          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">직접 접속 서버 주소</p>
            <div className="flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs text-foreground">{origin}</code>
              <button type="button" aria-label="서버 주소 복사" onClick={copyOrigin} className="inline-flex h-9 shrink-0 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90">
                {isCopied ? "복사됨" : "서버 주소 복사"}
              </button>
            </div>
            {localOrigin && <p className="text-xs text-muted-foreground">현재 로컬 주소입니다. 모바일에서 스캔하려면 같은 네트워크의 IP 또는 공개 HTTPS 주소로 접속하세요.</p>}
            {hasCopyError && <p role="alert" className="text-xs text-destructive">클립보드를 사용할 수 없습니다. 서버 주소를 직접 선택해 복사해 주세요.</p>}
          </div>
        </div>
      </div>
    </div>
  );
}
