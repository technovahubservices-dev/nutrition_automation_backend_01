function normalizeMobileNo(value) {
  return String(value || "").replace(/[^\d]/g, "");
}

function isDebugEnabled() {
  return String(process.env.WHATSAPP_DEBUG || "").toLowerCase() === "true";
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
  templateLanguage = "en_US",
  templateVariables = [],
}) {
  const graphApiVersion = process.env.GRAPH_API_VERSION || "v23.0";
  const token = process.env.WHATSAPP_TOKEN || "";
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || "";
  const resolvedTemplateName = String(
    templateName || process.env.WHATSAPP_TEMPLATE_NAME || ""
  ).trim();
  const resolvedTemplateLanguage = String(
    templateLanguage || process.env.WHATSAPP_TEMPLATE_LANGUAGE || "en_US"
  ).trim() || "en_US";

  if (!token || !phoneNumberId) {
    throw new Error("Missing WHATSAPP_TOKEN or WHATSAPP_PHONE_NUMBER_ID in environment variables.");
  }

  const to = normalizeMobileNo(sendNumber);
  if (!to) throw new Error("Valid WhatsApp phone number is required.");

  const templateParameters = buildTemplateParameters(templateVariables);
  const useTemplate = Boolean(resolvedTemplateName);
  const payload = useTemplate
    ? {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "template",
        template: {
          name: resolvedTemplateName,
          language: { code: resolvedTemplateLanguage },
          ...(templateParameters.length
            ? { components: [{ type: "body", parameters: templateParameters }] }
            : {}),
        },
      }
    : {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "text",
        text: { preview_url: false, body: String(message || "").trim() },
      };

  if (!useTemplate && !payload.text.body) {
    throw new Error("Message is required when template is not used.");
  }

  if (isDebugEnabled()) {
    console.log("[WhatsApp] Sending message", {
      to,
      type: payload.type,
      templateName: resolvedTemplateName || null,
    });
  }

  const response = await fetch(
    `https://graph.facebook.com/${graphApiVersion}/${phoneNumberId}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    }
  );
  const data = await response.json().catch(() => ({}));

  if (isDebugEnabled()) {
    console.log("[WhatsApp] Meta response", { ok: response.ok, status: response.status, data });
  }

  if (!response.ok) {
    throw new Error(`Meta API request failed: ${data?.error?.message || JSON.stringify(data)}`);
  }
  return data;
}

module.exports = { sendWhatsAppMessage };
