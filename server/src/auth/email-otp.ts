import { emailOTP, type EmailOTPOptions } from "better-auth/plugins";
import { logger } from "../middleware/logger.js";
import { maskEmail } from "./password-reset.js";
import { sendSmtpMail, type SmtpConfig } from "./smtp-mailer.js";

export const EMAIL_OTP_DISABLED_PATHS = [
  "/email-otp/request-password-reset",
  "/email-otp/reset-password",
  "/forget-password/email-otp",
  "/email-otp/verify-email",
  "/email-otp/check-verification-otp",
] as const;

type EmailOtpType = "sign-in" | "email-verification" | "forget-password";
export type EmailOtpDeliveryData = { email: string; otp: string; type: EmailOtpType };
export type EmailOtpDeliver = (data: EmailOtpDeliveryData) => Promise<void>;

type CreateEmailOtpPluginOptions = {
  smtpConfig: SmtpConfig;
  disableSignUp?: boolean;
  deliver?: EmailOtpDeliver;
};

function buildLoginCodeText(otp: string): string {
  return [
    "Hello,",
    "",
    "Your Paperwork sign-in code is:",
    "",
    otp,
    "",
    "This code expires in 5 minutes. If you did not request it, you can ignore this email.",
    "",
    "---",
    "",
    "안녕하세요,",
    "",
    "Paperwork 로그인 코드는 다음과 같습니다:",
    "",
    otp,
    "",
    "이 코드는 5분 동안만 유효합니다. 요청하지 않으셨다면 이 메일을 무시하셔도 됩니다.",
  ].join("\n");
}

async function deliverLoginCode(smtpConfig: SmtpConfig, data: EmailOtpDeliveryData): Promise<void> {
  await sendSmtpMail(smtpConfig, {
    to: data.email,
    subject: "Your Paperwork sign-in code / Paperwork 로그인 코드",
    text: buildLoginCodeText(data.otp),
  });
}

export function createEmailOtpPlugin({
  smtpConfig,
  disableSignUp = false,
  deliver,
}: CreateEmailOtpPluginOptions): ReturnType<typeof emailOTP> {
  const sendVerificationOTP: EmailOTPOptions["sendVerificationOTP"] = async (data) => {
    if (data.type !== "sign-in") {
      throw new Error("Email OTP is only enabled for sign-in");
    }
    const delivery = { email: data.email, otp: data.otp, type: data.type };
    try {
      if (deliver) await deliver(delivery);
      else await deliverLoginCode(smtpConfig, delivery);
      logger.info({ email: maskEmail(data.email) }, "Email OTP sign-in code sent");
    } catch {
      logger.warn({ email: maskEmail(data.email) }, "Email OTP sign-in code delivery failed");
      throw new Error("Email OTP delivery failed");
    }
  };

  return emailOTP({
    sendVerificationOTP,
    otpLength: 6,
    expiresIn: 300,
    allowedAttempts: 3,
    storeOTP: "hashed",
    disableSignUp,
  });
}
