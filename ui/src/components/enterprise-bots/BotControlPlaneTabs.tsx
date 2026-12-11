import { useState } from "react";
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
  const [guideOpen, setGuideOpen] = useState(false);
  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3100";
  const steps = buildEndpointSteps(origin);

  return (
    <div className="space-y-3" data-testid="bot-control-plane-endpoints">
      <div className="mx-auto w-full max-w-4xl px-4 pt-2 sm:px-6">
        <details
          open={guideOpen}
          data-testid="endpoint-onboarding-guide"
          className="rounded-lg border border-border bg-card/70 px-3 py-2 text-foreground"
        >
          <summary
            onClick={(event) => {
              event.preventDefault();
              setGuideOpen((open) => !open);
            }}
            className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden"
          >
            <span>처음 연결하시나요? 연결 순서 보기</span>
            <span aria-hidden="true" className="text-[11px]">{guideOpen ? "접기" : "펼치기"}</span>
          </summary>
          <ol className="mt-3 grid gap-2 border-t border-border pt-3 sm:grid-cols-2">
            {steps.map((step) => (
              <li key={step.title} className="rounded-md border border-border bg-muted/40 p-2.5">
                <h3 className="text-xs font-semibold text-foreground">{step.title}</h3>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">{step.body}</p>
                {"command" in step && (
                  <code className="mt-1.5 block overflow-x-auto rounded border border-border bg-card px-2 py-1 text-[11px] text-foreground">
                    {step.command}
                  </code>
                )}
              </li>
            ))}
          </ol>
        </details>
      </div>
      <PersonalEndpoints companyId={companyId} embedded />
    </div>
  );
}

export function BotControlPlaneExternalChannelsTab({ companyId }: { companyId?: string }) {
  return (
    <div
      data-testid="bot-control-plane-external-channels"
      className="w-full max-w-5xl space-y-4 text-foreground"
    >
      <ChannelConfig companyId={companyId} embedded />
      {companyId && (
        <div className="w-full max-w-4xl">
          <VoiceRealtimeConfigCard companyId={companyId} />
        </div>
      )}
    </div>
  );
}
