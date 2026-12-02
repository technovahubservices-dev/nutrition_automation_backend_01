const SEND_TIMEOUT_MS = 10_000;
const NAMED_REMINDER_TEMPLATE = "holistic_health_reminder";
const REMINDER_PARAMETER_NAMES = ["patient_name", "activity", "reminder_message", "scheduled_time"];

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

// Graph error text can echo recipient data or template values. Use fixed descriptions.
const META_ERROR_MESSAGES = new Map([
  [100, "Invalid Graph API parameter."],
  [190, "Meta access token invalid or expired."],
  [130429, "WhatsApp throughput limit reached."],
  [131008, "Required parameter is missing."],
  [131009, "Parameter value is invalid."],
  [131026, "Message undeliverable."],
  [132000, "Template parameter count does not match."],
  [132001, "Template not found for the specified name and language."],
  [132005, "Translated template text is too long."],
  [132012, "Template parameter format does not match."],
  [132015, "Message template is paused."],
  [132016, "Message template is disabled."]
]);

function logMetaFailure(reason, response, metaError, sensitiveValues) {
  const code = Number.isSafeInteger(metaError?.code) ? metaError.code : null;
  const subcode = Number.isSafeInteger(metaError?.error_subcode) ? metaError.error_subcode : null;
  const traceId = metaError?.fbtrace_id || response?.headers.get("x-fb-trace-id");
  const safeTraceId = typeof traceId === "string"
    && /^[a-z][a-z0-9_-]{5,63}$/i.test(traceId)
    && !/\d{7,}/.test(traceId)
    && !sensitiveValues.some(value => value && traceId.includes(value))
    ? traceId : null;

  console.warn("[WhatsApp] Meta send failed", JSON.stringify({
    reason,
    httpStatus: response?.status ?? null,
    metaErrorCode: code,
    metaErrorMessage: META_ERROR_MESSAGES.get(code)
      ?? (typeof metaError?.message === "string" ? "Provider error text withheld." : null),
    metaErrorSubcode: subcode,
    metaTraceId: safeTraceId
  }));
}

function buildTemplateParameters(templateName, templateVariables) {
  if (templateName === NAMED_REMINDER_TEMPLATE) {
    const isOrderedList = Array.isArray(templateVariables);
    const isNamedObject = templateVariables !== null && typeof templateVariables === "object" && !isOrderedList;
    const values = isOrderedList
      ? templateVariables
      : REMINDER_PARAMETER_NAMES.map(name => isNamedObject && Object.hasOwn(templateVariables, name)
        ? templateVariables[name] : undefined);
    if (values.length !== REMINDER_PARAMETER_NAMES.length
        || (isNamedObject && Object.keys(templateVariables).length !== REMINDER_PARAMETER_NAMES.length)
        || values.some(value => typeof value !== "string" || !value.trim())) {
      throw new WhatsAppSendError(
        "template_parameters",
        "The reminder template requires four non-empty text values: " + REMINDER_PARAMETER_NAMES.join(", ") + ".",
        400
      );
    }
    return REMINDER_PARAMETER_NAMES.map((parameter_name, index) => ({
      type: "text", parameter_name, text: values[index]
    }));
  }

  if (templateVariables && typeof templateVariables === "object" && !Array.isArray(templateVariables)) {
    throw new WhatsAppSendError("template_parameters", "This template requires positional values.", 400);
  }
  if (!templateVariables) return [];
  const values = Array.isArray(templateVariables)
    ? templateVariables
    : String(templateVariables).split(",").map((value) => value.trim()).filter(Boolean);
  return values.map((value) => ({ type: "text", text: String(value) }));
}

async function sendWhatsAppMessage({
  sendNumber,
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
  if (!name) {
    throw new WhatsAppSendError("configuration", "A WhatsApp template is required.", 503);
  }

  const parameters = buildTemplateParameters(name, templateVariables);
  const payload = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    ...(callbackData && { biz_opaque_callback_data: callbackData }),
    type: "template",
    template: {
      name,
      language: { code: language },
      ...(parameters.length && { components: [{ type: "body", parameters }] })
    }
  };

  const sensitiveValues = [token, process.env.WHATSAPP_APP_SECRET, to, ...parameters.map(({ text }) => text)];
  const signal = AbortSignal.timeout(SEND_TIMEOUT_MS);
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
        signal
      }
    );
  } catch {
    logMetaFailure(signal.aborted ? "request_timeout" : "transport_error", null, null, sensitiveValues);
    throw new WhatsAppSendError("unconfirmed", "WhatsApp send outcome could not be confirmed.", 502, true);
  }

  let data;
  let bodyError;
  try {
    data = await response.json();
  } catch (error) {
    bodyError = signal.aborted ? "response_timeout"
      : error instanceof SyntaxError ? "invalid_json_response" : "unreadable_response";
  }

  if (!response.ok) {
    logMetaFailure(bodyError || "http_error", response, data?.error, sensitiveValues);
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      const error = new WhatsAppSendError("rejected", "Meta rejected the WhatsApp message.", 502);
      if ([130429, 131056, 80007].includes(data?.error?.code)) {
        error.retryable = true;
        const header = response.headers.get("retry-after");
        const seconds = /^\d+$/.test(header || "") ? Number(header) : NaN;
        const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
        error.retryAfterMs = Number.isFinite(delay) ? Math.max(60_000, delay) : 60_000;
      }
      throw error;
    }
    throw new WhatsAppSendError("unconfirmed", "WhatsApp send outcome could not be confirmed.", 502, true);
  }

  const whatsappMessageId = data?.messages?.[0]?.id;
  if (!isWhatsAppMessageId(whatsappMessageId)) {
    const reason = bodyError || (whatsappMessageId == null ? "missing_message_id" : "invalid_message_id");
    logMetaFailure(reason, response, data?.error, sensitiveValues);
    throw new WhatsAppSendError("unconfirmed", "WhatsApp send outcome could not be confirmed.", 502, true);
  }
  return { whatsappMessageId };
}

module.exports = {
  NAMED_REMINDER_TEMPLATE,
  isWhatsAppMessageId,
  isWhatsAppSendEnabled,
  normalizeMobileNo,
  sendWhatsAppMessage,
  WhatsAppSendError
};
