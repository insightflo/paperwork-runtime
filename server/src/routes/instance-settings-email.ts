import { Router, type Request } from "express";
import type { Db } from "@paperwork/db";
import { testEmailDeliverySchema } from "@paperwork/shared/validators/instance";
import { badRequest, forbidden } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { validate } from "../middleware/validate.js";
import { maskEmail } from "../auth/password-reset.js";
import { sendSmtpMail } from "../auth/smtp-mailer.js";
import { instanceSettingsService } from "../services/index.js";

function assertCanManageInstanceSettings(req: Request) {
  if (req.actor.type !== "board") throw forbidden("Board access required");
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
  throw forbidden("Instance admin access required");
}

function buildTestEmailText(): string {
  return [
    "Hello,",
    "",
    "This is a Paperwork SMTP test email. Your email delivery settings are working.",
    "",
    "---",
    "",
    "안녕하세요,",
    "",
    "Paperwork SMTP 테스트 메일입니다. 이메일 발송 설정이 정상적으로 동작하고 있습니다.",
  ].join("\n");
}

function resolveRecipientEmail(req: Request): string {
  const explicit = typeof req.body.recipientEmail === "string" ? req.body.recipientEmail.trim() : "";
  const sessionEmail = typeof req.actor.email === "string" ? req.actor.email.trim() : "";
  const recipientEmail = explicit || sessionEmail;
  if (!recipientEmail) {
    throw badRequest("recipientEmail is required when the requesting admin has no session email");
  }
  return recipientEmail;
}

export function instanceSettingsEmailRoutes(db: Db) {
  const router = Router();
  const svc = instanceSettingsService(db);

  router.post(
    "/instance/settings/general/email/test",
    validate(testEmailDeliverySchema),
    async (req, res) => {
      assertCanManageInstanceSettings(req);
      res.setHeader("Cache-Control", "no-store");
      const recipientEmail = resolveRecipientEmail(req);
      const smtpConfig = await svc.resolveDraftSmtpConfigForTest(req.body.draft);
      try {
        await sendSmtpMail(smtpConfig, {
          to: recipientEmail,
          subject: "Paperwork SMTP test email / Paperwork SMTP 테스트 메일",
          text: buildTestEmailText(),
        });
      } catch {
        logger.warn({ recipientEmail: maskEmail(recipientEmail) }, "SMTP test email delivery failed");
        res.status(502).json({ error: "SMTP test email delivery failed" });
        return;
      }
      logger.info({ recipientEmail: maskEmail(recipientEmail) }, "SMTP test email sent");
      res.json({ ok: true });
    },
  );

  return router;
}
