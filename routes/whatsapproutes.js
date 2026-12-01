const express = require("express");
const authMiddleware = require("../middleware/authMiddleware");
const requireActiveAdmin = require("../middleware/requireActiveAdmin");
const {
  normalizeMobileNo,
  sendWhatsAppMessage,
  WhatsAppSendError
} = require("../services/whatsappService");

const router = express.Router();

router.post("/send", authMiddleware, requireActiveAdmin, async (req, res) => {
  const { sendNumber, message, templateName, templateLanguage, templateVariables } = req.body || {};
  const recipient = normalizeMobileNo(sendNumber);
  if (!recipient) {
    return res.status(400).json({ success: false, error: "A valid international WhatsApp number is required." });
  }

  const allowedRecipients = (process.env.WHATSAPP_TEST_RECIPIENT_ALLOWLIST || "")
    .split(",").map(normalizeMobileNo);
  if (!allowedRecipients.includes(recipient)) {
    return res.status(403).json({ success: false, error: "Recipient is not approved for WhatsApp tests." });
  }

  if ([message, templateName, templateLanguage].some(value => value != null && typeof value !== "string")
      || (templateVariables != null && typeof templateVariables !== "string"
          && !(Array.isArray(templateVariables) && templateVariables.every(value => typeof value === "string")))) {
    return res.status(400).json({ success: false, error: "Invalid WhatsApp test message." });
  }

  try {
    const result = await sendWhatsAppMessage({
      sendNumber: recipient, message, templateName, templateLanguage, templateVariables
    });
    return res.json({ success: true, whatsappMessageId: result.whatsappMessageId });
  } catch (error) {
    if (error instanceof WhatsAppSendError) {
      return res.status(error.status).json({ success: false, error: error.message });
    }
    return res.status(500).json({ success: false, error: "WhatsApp test send failed." });
  }
});

module.exports = router;
