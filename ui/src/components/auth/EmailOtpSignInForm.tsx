import { useEffect, useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { authApi, authErrorMessage } from "../../api/auth";
import { Button } from "@/components/ui/button";

const RESEND_COOLDOWN_SECONDS = 60;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const inputClass =
  "w-full rounded-lg border border-input bg-background/60 px-3 py-2 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary/60 focus:ring-2 focus:ring-ring/20 dark:bg-background";
const labelClass =
  "mb-1.5 block text-[10.5px] font-semibold uppercase tracking-[0.12em] text-muted-foreground";
const errorBoxClass =
  "rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive";

function formatOtpError(error: unknown, fallback: string): string {
  if (typeof authErrorMessage === "function") return authErrorMessage(error, fallback);
  return error instanceof Error ? error.message : fallback;
}

export function EmailOtpSignInForm({ onSuccess }: { onSuccess: () => void | Promise<void> }) {
  const [step, setStep] = useState<"email" | "verify">("email");
  const [email, setEmail] = useState("");
  const [sentEmail, setSentEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [cooldown, setCooldown] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [invalidField, setInvalidField] = useState<"email" | "code" | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => setCooldown((prev) => (prev <= 1 ? 0 : prev - 1)), 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

  const sendMutation = useMutation({
    mutationFn: (targetEmail: string) => authApi.sendEmailOtp(targetEmail),
    onSuccess: (_data, targetEmail) => {
      const isResend = step === "verify" && sentEmail === targetEmail;
      setSentEmail(targetEmail);
      setStep("verify");
      setOtp("");
      setError(null);
      setInvalidField(null);
      setCooldown(RESEND_COOLDOWN_SECONDS);
      setStatusMessage(
        isResend
          ? `${targetEmail} 주소로 6자리 인증 코드를 다시 보냈습니다.`
          : `${targetEmail} 주소로 6자리 인증 코드를 보냈습니다. 메일함을 확인해 주세요.`,
      );
    },
    onError: (err) => {
      setStatusMessage(null);
      setInvalidField(null);
      setError(formatOtpError(err, "인증 코드를 보내지 못했습니다. 잠시 후 다시 시도해 주세요."));
    },
  });

  const verifyMutation = useMutation({
    mutationFn: ({ targetEmail, code }: { targetEmail: string; code: string }) =>
      authApi.signInEmailOtp(targetEmail, code),
    onSuccess: async () => {
      setError(null);
      setInvalidField(null);
      await onSuccess();
    },
    onError: (err) => {
      setInvalidField(null);
      setError(formatOtpError(err, "인증 코드가 올바르지 않거나 만료되었습니다."));
    },
  });

  const handleSendSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (sendMutation.isPending) return;
    const trimmed = email.trim();
    if (!EMAIL_PATTERN.test(trimmed)) {
      setStatusMessage(null);
      setInvalidField("email");
      setError("올바른 이메일 주소를 입력해 주세요.");
      return;
    }
    setError(null);
    setInvalidField(null);
    sendMutation.mutate(trimmed);
  };

  const handleVerifySubmit = (event: FormEvent) => {
    event.preventDefault();
    if (verifyMutation.isPending) return;
    const digits = otp.trim();
    if (digits.length !== 6) {
      setInvalidField("code");
      setError("6자리 숫자 인증 코드를 입력해 주세요.");
      return;
    }
    setError(null);
    setInvalidField(null);
    verifyMutation.mutate({ targetEmail: sentEmail, code: digits });
  };

  const resetToEmailStep = () => {
    setStep("email");
    setOtp("");
    setCooldown(0);
    setError(null);
    setInvalidField(null);
    setStatusMessage(null);
  };

  if (step === "email") {
    const canSend = email.trim().length > 0;
    const describedBy = ["auth-otp-email-hint", invalidField === "email" ? "auth-otp-error" : null].filter(Boolean).join(" ");
    return (
      <form className="mt-6 space-y-4" onSubmit={handleSendSubmit} noValidate>
        <div>
          <label htmlFor="auth-otp-email" className={labelClass}>이메일</label>
          <input
            id="auth-otp-email" name="auth-otp-email" type="email" inputMode="email" spellCheck={false}
            autoComplete="email" placeholder="name@example.com" value={email}
            onChange={(event) => setEmail(event.target.value)}
            aria-invalid={invalidField === "email" || undefined} aria-describedby={describedBy} className={inputClass}
          />
          <p id="auth-otp-email-hint" className="mt-1.5 text-xs text-muted-foreground">
            입력한 이메일로 5분간 유효한 6자리 로그인 코드를 보내드립니다.
          </p>
        </div>
        {error && <p id="auth-otp-error" role="alert" className={errorBoxClass}>{error}</p>}
        <Button
          type="submit" disabled={sendMutation.isPending} aria-disabled={!canSend || sendMutation.isPending}
          className={`h-10 w-full rounded-lg bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 ${!canSend && !sendMutation.isPending ? "opacity-50" : ""}`}
        >
          {sendMutation.isPending ? "인증 코드 보내는 중…" : "인증 코드 보내기"}
        </Button>
      </form>
    );
  }

  const canVerify = otp.trim().length === 6;
  const codeDescribedBy = ["auth-otp-code-hint", invalidField === "code" ? "auth-otp-error" : null].filter(Boolean).join(" ");

  return (
    <form className="mt-6 space-y-4" onSubmit={handleVerifySubmit} noValidate>
      <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
        <span className="truncate font-medium text-foreground">{sentEmail}</span>
        <button
          type="button"
          className="shrink-0 font-medium text-muted-foreground underline underline-offset-2 transition-colors hover:text-primary"
          onClick={resetToEmailStep}
        >
          다른 이메일 사용
        </button>
      </div>
      <div>
        <label htmlFor="auth-otp-code" className={labelClass}>6자리 인증 코드</label>
        <input
          id="auth-otp-code" name="auth-otp-code" type="text" inputMode="numeric" autoComplete="one-time-code"
          maxLength={6} pattern="[0-9]{6}" placeholder="000000" value={otp}
          onChange={(event) => setOtp(event.target.value.replace(/\D/g, "").slice(0, 6))}
          aria-invalid={invalidField === "code" || undefined} aria-describedby={codeDescribedBy}
          className={`${inputClass} text-center font-mono text-base tracking-[0.35em] tabular-nums`}
        />
        <p id="auth-otp-code-hint" className="mt-1.5 text-xs text-muted-foreground">
          메일로 받은 6자리 숫자 코드를 입력하세요.
        </p>
      </div>
      {error && <p id="auth-otp-error" role="alert" className={errorBoxClass}>{error}</p>}
      {statusMessage && (
        <p role="status" aria-live="polite" className="rounded-lg border border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] px-3 py-2 text-xs text-[var(--pw-token-success-text)]">
          {statusMessage}
        </p>
      )}
      <Button
        type="submit" disabled={verifyMutation.isPending} aria-disabled={!canVerify || verifyMutation.isPending}
        className={`h-10 w-full rounded-lg bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 ${!canVerify && !verifyMutation.isPending ? "opacity-50" : ""}`}
      >
        {verifyMutation.isPending ? "로그인 확인 중…" : "코드로 로그인"}
      </Button>
      <div className="flex items-center justify-between pt-1 text-xs text-muted-foreground">
        <span>메일이 도착하지 않았나요?</span>
        <button
          type="button"
          disabled={cooldown > 0 || sendMutation.isPending || verifyMutation.isPending}
          className="font-medium text-foreground underline underline-offset-2 transition-colors hover:text-primary disabled:cursor-not-allowed disabled:no-underline disabled:opacity-50"
          onClick={() => sendMutation.mutate(sentEmail)}
        >
          {cooldown > 0 ? `코드 다시 보내기 (${cooldown}초)` : "코드 다시 보내기"}
        </button>
      </div>
    </form>
  );
}
