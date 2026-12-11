import { useMemo, useRef, useState } from "react";
import { Link, useInRouterContext } from "react-router-dom";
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

type PushState = NotificationPermission | "unsupported";
const TOUCH_CLASS = "inline-flex min-h-11 items-center justify-center rounded-md px-3 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const SECONDARY_TOUCH = `${TOUCH_CLASS} border border-border bg-card text-foreground transition-colors hover:bg-muted`;

function readPushState(): PushState {
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}
const pushCapable = () => typeof window !== "undefined" && "PushManager" in window && "serviceWorker" in navigator;

export function EndpointMobileConnectPanel({ origin }: EndpointMobileConnectPanelProps) {
  const inRouter = useInRouterContext();
  const [push, setPush] = useState<PushState>(readPushState);
  const [pushNote, setPushNote] = useState<string | null>(null);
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

  const enablePush = async () => {
    setPushNote(null);
    try { setPush(await Notification.requestPermission()); }
    catch { setPushNote("알림 권한을 요청하지 못했습니다. 브라우저 설정에서 직접 허용해 주세요."); }
  };
  const testPush = async () => {
    setPushNote(null);
    try {
      const title = "Paperwork 알림 테스트";
      const body = "모바일 푸시 알림이 정상적으로 표시됩니다.";
      const registration = pushCapable() ? await navigator.serviceWorker.getRegistration() : undefined;
      if (registration) await registration.showNotification(title, { body });
      else new Notification(title, { body });
    } catch { setPushNote("이 기기에서는 테스트 알림을 표시하지 못했습니다."); }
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
          {MOBILE_QUICK_LINKS.map((link) => inRouter
            ? <Link key={link.href} to={link.href} className={SECONDARY_TOUCH}>{link.label}</Link>
            : <a key={link.href} href={link.href} className={SECONDARY_TOUCH}>{link.label}</a>)}
        </nav>
      </div>

      <div aria-label="모바일 푸시 알림 상태" role="group" className="flex flex-wrap items-center justify-between gap-2 border-y border-border py-2 text-sm">
        <span className="flex flex-wrap items-center gap-2">
          <span role="status" className={`inline-flex h-6 items-center rounded-full border px-2 text-xs font-medium ${push === "granted" ? "border-emerald-600/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "border-border text-muted-foreground"}`}>
            {push === "granted" ? "모바일 푸시 알림 켜짐" : push === "unsupported" ? "푸시 알림 미지원" : "알림 권한 필요"}
          </span>
          <span className="text-xs text-muted-foreground">
            {push === "granted" ? "승인 요청과 미션 결과를 이 기기로 받습니다." : push === "denied" ? "브라우저 설정에서 이 사이트의 알림을 허용해 주세요."
              : push === "unsupported" ? "홈 화면에 추가한 앱이나 최신 모바일 브라우저에서 켤 수 있습니다." : "승인 요청을 놓치지 않도록 알림을 켜 주세요."}
          </span>
        </span>
        {push === "default" && <button type="button" onClick={() => void enablePush()} className={`${TOUCH_CLASS} bg-primary text-primary-foreground hover:opacity-90`}>알림 켜기</button>}
        {push === "granted" && <button type="button" onClick={() => void testPush()} className={SECONDARY_TOUCH}>테스트 알림</button>}
        {pushNote && <p role="alert" className="w-full text-xs text-destructive">{pushNote}</p>}
      </div>

      <div className="grid gap-4 sm:grid-cols-[auto_1fr] sm:items-start">
        <div className="flex flex-col items-center gap-2 rounded-xl border-2 border-foreground bg-white p-3 text-black">
          {qr ? (
            <svg role="img" aria-label="모바일 접속 QR 코드" viewBox={`0 0 ${qr.viewBoxSize} ${qr.viewBoxSize}`} className="h-36 w-36 text-black" shapeRendering="crispEdges">
              <path d={qr.path} fill="currentColor" />
            </svg>
          ) : (
            <p className="flex h-36 w-36 items-center justify-center text-center text-xs text-black">
              아래 서버 주소를 직접 복사해 모바일 브라우저에서 열어 주세요.
            </p>
          )}
          <span className="text-[11px] font-medium text-black">카메라로 스캔해 바로 접속</span>
        </div>

        <div className="min-w-0 space-y-3">
          <ol aria-label="모바일 원격 연결 2단계" className="space-y-1 text-sm font-medium text-foreground">
            <li>1. 모바일 카메라로 QR을 스캔해 서버에 접속합니다.</li>
            <li>2. 홈 화면에 추가한 뒤 알림을 켜면 승인·미션을 원격으로 처리합니다.</li>
          </ol>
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
              <button type="button" aria-label="서버 주소 복사" onClick={copyOrigin} className={`${TOUCH_CLASS} shrink-0 bg-primary text-primary-foreground hover:opacity-90`}>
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
