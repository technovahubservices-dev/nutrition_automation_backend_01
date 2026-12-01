const SEND_TIMEOUT_MS = 10_000;

function normalizeMobileNo(value) {
  const number = typeof value === "string" ? value.trim() : "";
  if (!/^\+?[\d\s().-]+$/.test(number)) return "";
  const digits = number.replace(/\D/g, "");
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : "";
}

function isWhatsAppSendEnabled() {
  return process.env.WHATSAPP_SEND_ENABLED?.trim().toLowerCase() === "true";
}

function isWhatsAppMessageId(value) {
  return typeof value === "string" && /^wamid\.[\w+=/.-]{1,500}$/.test(value);
}

class WhatsAppSendError extends Error {
  constructor(code, message, status, ambiguous = false) {
    super(message);
    this.code = code;
    this.status = status;
    this.ambiguous = ambiguous;
  }
}

function buildTemplateParameters(templateVariables) {
  if (!templateVariables) return [];
  const values = Array.isArray(templateVariables)
    ? templateVariables
    : String(templateVariables).split(",").map((value) => value.trim()).filter(Boolean);
  return values.map((value) => ({ type: "text", text: String(value) }));
}

async function sendWhatsAppMessage({
  sendNumber,
  message,
  templateName,
  templateLanguage,
  templateVariables,
  callbackData
}) {
  if (!isWhatsAppSendEnabled()) {
    throw new WhatsAppSendError("disabled", "WhatsApp sending is disabled.", 503);
  }

  const graphApiVersion = process.env.GRAPH_API_VERSION?.trim() || "v23.0";
  const token = process.env.WHATSAPP_TOKEN?.trim();
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  if (!token || !/^\d+$/.test(phoneNumberId || "") || !/^v\d+\.\d+$/.test(graphApiVersion)) {
    throw new WhatsAppSendError("configuration", "WhatsApp sender is not configured.", 503);
  }

  const to = normalizeMobileNo(sendNumber);
  if (!to) {
    throw new WhatsAppSendError("recipient", "A valid international WhatsApp number is required.", 400);
  }

  const name = templateName?.trim() || process.env.WHATSAPP_TEMPLATE_NAME?.trim();
  const language = templateLanguage?.trim()
    || process.env.WHATSAPP_TEMPLATE_LANGUAGE?.trim()
    || "en_US";
  const body = String(message || "").trim();
  if (!name && !body) {
    throw new WhatsAppSendError("message", "A message is required when a template is not used.", 400);
  }

  const parameters = buildTemplateParameters(templateVariables);
  const payload = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    ...(callbackData && { biz_opaque_callback_data: callbackData }),
    ...(name
      ? {
          type: "template",
          template: {
            name,
            language: { code: language },
            ...(parameters.length && { components: [{ type: "body", parameters }] })
          }
        }
      : { type: "text", text: { preview_url: false, body } })
  };

  let response;
  try {
    response = await fetch(
      `https://graph.facebook.com/${graphApiVersion}/${phoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
      }
    );
  } catch {
    throw new WhatsAppSendError("unconfirmed", "WhatsApp send outcome could not be confirmed.", 502, true);
  }

  if (!response.ok) {
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      throw new WhatsAppSendError("rejected", "Meta rejected the WhatsApp message.", 502);
    }
    throw new WhatsAppSendError("unconfirmed", "WhatsApp send outcome could not be confirmed.", 502, true);
  }

  const data = await response.json().catch(() => null);
  const whatsappMessageId = data?.messages?.[0]?.id;
  if (!isWhatsAppMessageId(whatsappMessageId)) {
    throw new WhatsAppSendError("unconfirmed", "WhatsApp send outcome could not be confirmed.", 502, true);
  }
  return { whatsappMessageId };
}

module.exports = {
  isWhatsAppMessageId,
  isWhatsAppSendEnabled,
  normalizeMobileNo,
  sendWhatsAppMessage,
  WhatsAppSendError
};
