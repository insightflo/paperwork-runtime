import { ChannelConfig } from "../../pages/ChannelConfig";
import { PersonalEndpoints } from "../../pages/PersonalEndpoints";
import { VoiceRealtimeConfigCard } from "../VoiceRealtimeConfigCard";

function buildEndpointSteps(origin: string) {
  return [
    {
      title: "1. 단말 설치 · 모바일 연결",
      body: "device.guide에서 macOS·Windows 프리빌드 설치기를 실행하거나, 모바일 기기는 QR로 PWA 컨트롤러를 연결합니다.",
    },
    {
      title: "2. 페어링 코드 발급",
      body: "아래 개인 단말 패널에서 6자리 페어링 코드를 발급해 단말 등록에 사용합니다.",
    },
    {
      title: "3. 폴더 허용 목록 설정",
      body: "봇이 읽거나 쓸 수 있는 폴더만 절대 경로 기준으로 좁게 허용합니다.",
    },
    {
      title: "4. 준비 상태 점검",
      body: `단말에서 endpoint-doctor를 실행해 현재 서버(${origin}) 연결, 토큰, 폴더 권한을 확인합니다.`,
      command: "paperwork-bot endpoint-doctor",
    },
  ] as const;
}

export function BotControlPlaneEndpointsTab({ companyId }: { companyId?: string }) {
  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3100";
  const steps = buildEndpointSteps(origin);

  return (
    <div className="space-y-4" data-testid="bot-control-plane-endpoints">
      <section
        aria-labelledby="bot-control-plane-device-guide"
        className="rounded-xl border border-border bg-card p-4 text-foreground shadow-sm"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">device.guide</p>
            <h2 id="bot-control-plane-device-guide" className="mt-1 text-base font-semibold">
              개인 단말 온보딩 · 준비 상태 체크리스트
            </h2>
            <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
              로컬 실행기를 연결하기 전에 설치, 페어링, 폴더 허용 목록, endpoint-doctor 점검 순서를 확인하세요.
            </p>
          </div>
          <span className="rounded-full border border-border bg-muted/40 px-2.5 py-1 text-xs font-medium text-muted-foreground">
            4 steps
          </span>
        </div>
        <ol className="mt-4 grid gap-2 sm:grid-cols-2">
          {steps.map((step) => (
            <li key={step.title} className="rounded-lg border border-border bg-muted/40 p-3">
              <h3 className="text-sm font-semibold text-foreground">{step.title}</h3>
              <p className="mt-1 text-sm leading-5 text-muted-foreground">{step.body}</p>
              {"command" in step && (
                <code className="mt-2 block overflow-x-auto rounded-md border border-border bg-card px-2 py-1 text-xs text-foreground">
                  {step.command}
                </code>
              )}
            </li>
          ))}
        </ol>
      </section>
      <PersonalEndpoints companyId={companyId} embedded />
    </div>
  );
}

export function BotControlPlaneExternalChannelsTab({ companyId }: { companyId?: string }) {
  return (
    <section
      data-testid="bot-control-plane-external-channels"
      className="space-y-4 rounded-xl border border-border bg-card p-3 text-foreground shadow-sm sm:p-4"
    >
      <ChannelConfig companyId={companyId} embedded />
      {companyId && <VoiceRealtimeConfigCard companyId={companyId} />}
    </section>
  );
}
