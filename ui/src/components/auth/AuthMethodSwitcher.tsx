import type { AuthMethodsCapabilities } from "../../api/auth";

export type ActiveEmailAuthMethod = "password" | "otp";

export const FALLBACK_AUTH_METHODS: AuthMethodsCapabilities = {
  emailPassword: true,
  emailOtp: false,
  passwordResetAvailable: false,
};

const tabBaseClass =
  "rounded-lg px-3 py-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const tabActiveClass = `${tabBaseClass} bg-card font-semibold text-foreground shadow-xs`;
const tabInactiveClass = `${tabBaseClass} font-medium text-muted-foreground hover:text-foreground`;

export function AuthMethodSwitcher({
  methods,
  activeMethod,
  onSelect,
}: {
  methods: AuthMethodsCapabilities;
  activeMethod: ActiveEmailAuthMethod;
  onSelect: (method: ActiveEmailAuthMethod) => void;
}) {
  if (!methods.emailPassword || !methods.emailOtp) return null;

  return (
    <div role="group" aria-label="로그인 방식 선택" className="mt-5 grid grid-cols-2 gap-1 rounded-xl border border-border bg-muted/50 p-1">
      <button
        type="button"
        data-auth-method="password"
        aria-pressed={activeMethod === "password"}
        className={activeMethod === "password" ? tabActiveClass : tabInactiveClass}
        onClick={() => onSelect("password")}
      >
        이메일 · 비밀번호
      </button>
      <button
        type="button"
        data-auth-method="otp"
        aria-pressed={activeMethod === "otp"}
        className={activeMethod === "otp" ? tabActiveClass : tabInactiveClass}
        onClick={() => onSelect("otp")}
      >
        이메일 인증 코드
      </button>
    </div>
  );
}

export function AuthMethodNotice({
  methods,
  mode,
  hasSocialProviders,
}: {
  methods: AuthMethodsCapabilities;
  mode: "sign_in" | "sign_up" | "forgot_password" | "reset_password";
  hasSocialProviders: boolean;
}) {
  if (!methods.emailPassword && !methods.emailOtp) {
    return (
      <div className="mt-5 rounded-xl border border-border bg-muted/40 px-3.5 py-3 text-xs leading-5 text-muted-foreground">
        {hasSocialProviders
          ? "이 인스턴스는 소셜 로그인 전용으로 설정되어 있습니다. 아래 소셜 계정으로 계속하세요."
          : "사용 가능한 이메일 로그인 방식이 비활성화되어 있습니다. 인스턴스 관리자에게 문의하세요."}
      </div>
    );
  }
  if (mode === "forgot_password" && !methods.passwordResetAvailable) {
    return (
      <p className="mt-4 rounded-lg border border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] px-3 py-2 text-xs leading-5 text-[var(--pw-token-warning-text)]">
        이메일 발송 서버(SMTP)가 설정되지 않아 비밀번호 재설정 메일이 전송되지 않을 수 있습니다. 관리자에게 SMTP 설정을 요청하세요.
      </p>
    );
  }
  return null;
}
