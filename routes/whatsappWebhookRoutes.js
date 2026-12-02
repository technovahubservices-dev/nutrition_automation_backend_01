const { createHmac, timingSafeEqual } = require("node:crypto");
const express = require("express");
const ReminderLog = require("../models/ReminderLog");
const { isWhatsAppMessageId } = require("../services/whatsappService");

const router = express.Router();
const supportedStatuses = new Set(["sent", "delivered", "read", "failed"]);
const asArray = value => Array.isArray(value) ? value : [];

function matches(actual, expected) {
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function logWebhookRequest(req, res, next) {
  const { method, baseUrl: path } = req;
  const timestamp = new Date().toISOString();
  const details = res.locals.webhookLog = {
    signatureValidation: method === "GET" ? "not_applicable" : "not_checked",
    eventType: method === "GET" ? "verification" : "unknown"
  };

  res.once("finish", () => {
    const status = res.statusCode;
    console.info("[WhatsApp webhook]", JSON.stringify({
      timestamp,
      method,
      path,
      ...details,
      outcome: status >= 200 && status < 300 ? "accepted" : "rejected",
      status
    }));
  });
  next();
}

router.get("/", logWebhookRequest, (req, res) => {
  const token = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  const { "hub.mode": mode, "hub.verify_token": supplied, "hub.challenge": challenge } = req.query;
  if (!token || mode !== "subscribe" || typeof supplied !== "string"
      || typeof challenge !== "string" || !challenge
      || !matches(Buffer.from(supplied), Buffer.from(token))) {
    return res.sendStatus(403);
  }
  return res.type("text/plain").send(challenge);
});

router.post("/", logWebhookRequest, express.raw({ type: "application/json", limit: "1mb", inflate: false }), async (req, res) => {
  const secret = process.env.WHATSAPP_APP_SECRET;
  const signature = req.get("X-Hub-Signature-256");
  const log = res.locals.webhookLog;
  if (!secret) return res.sendStatus(403);
  log.signatureValidation = "invalid";
  if (!Buffer.isBuffer(req.body) || !/^sha256=[0-9a-f]{64}$/i.test(signature || "")) {
    return res.sendStatus(403);
  }
  const expected = createHmac("sha256", secret).update(req.body).digest();
  if (!matches(Buffer.from(signature.slice(7), "hex"), expected)) return res.sendStatus(403);
  log.signatureValidation = "valid";

  let payload;
  try {
    payload = JSON.parse(req.body.toString("utf8"));
  } catch {
    return res.sendStatus(400);
  }
  log.eventType = "other";
  if (payload?.object !== "whatsapp_business_account") return res.sendStatus(200);

  const events = [];
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  for (const entry of asArray(payload.entry)) {
    for (const change of asArray(entry?.changes)) {
      if (change?.field !== "messages") continue;
      const statuses = asArray(change.value?.statuses);
      if (statuses.length) {
        log.eventType = "message_status";
      } else if (log.eventType === "other") {
        log.eventType = asArray(change.value?.messages).length ? "incoming_message" : "messages";
      }

      if (!phoneNumberId || change.value?.metadata?.phone_number_id !== phoneNumberId) continue;
      for (const item of statuses) {
        if (!isWhatsAppMessageId(item?.id) || !supportedStatuses.has(item.status)) continue;
        const seconds = Number(item.timestamp);
        if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 8_640_000_000_000) continue;
        events.push({
          whatsappMessageId: item.id,
          status: item.status,
          at: new Date(seconds * 1000),
          callbackData: item.biz_opaque_callback_data,
          failureReason: item.status === "failed" ? "Meta reported a WhatsApp delivery failure." : undefined
        });
      }
    }
  }

  try {
    await ReminderLog.recordProviderStatuses(events);
    return res.sendStatus(200);
  } catch {
    return res.sendStatus(503);
  }
});

router.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  return res.sendStatus([400, 413, 415].includes(error.status) ? error.status : 500);
});

module.exports = router;
