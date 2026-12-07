const crypto = require("node:crypto");
const express = require("express");
const authMiddleware = require("../middleware/authMiddleware");
const requireActiveAdmin = require("../middleware/requireActiveAdmin");
const auth = require("../services/googleDriveAuth");

const router = express.Router();
const states = new Map();
const FRONTEND_REDIRECT = process.env.GOOGLE_OAUTH_SUCCESS_REDIRECT || "/automation/patients";

function redirectWithStatus() {
  const target = new URL(FRONTEND_REDIRECT, "http://localhost");
  target.searchParams.set("googleDrive", "connected");
  return FRONTEND_REDIRECT.startsWith("/") ? `${target.pathname}${target.search}` : target.toString();
}

router.get("/callback", async (req, res) => {
  const entry = states.get(req.query.state);
  if (!entry || entry.expiresAt < Date.now() || !req.query.code || req.query.error) return res.status(400).json({ message: "Invalid or expired Google authorization request." });
  states.delete(req.query.state);
  try {
    await auth.saveAuthorization(await auth.exchangeCode(req.query.code));
    return res.redirect(redirectWithStatus());
  } catch (error) {
    if (error instanceof auth.GoogleDriveConfigurationError) return res.status(503).json({ message: "Google Drive is not configured." });
    return res.status(502).json({ message: "Google Drive authorization failed." });
  }
});

router.use(authMiddleware, requireActiveAdmin);

router.get("/status", async (req, res) => {
  try { return res.json(await auth.connectionStatus()); } catch { return res.status(503).json({ message: "Google Drive connection status is unavailable." }); }
});

router.get("/authorize", (req, res) => {
  try {
    const state = crypto.randomBytes(32).toString("base64url");
    states.set(state, { adminId: req.admin.adminId, expiresAt: Date.now() + 10 * 60 * 1000 });
    return res.json({ authorizationUrl: auth.authorizationUrl(state) });
  } catch (error) {
    if (error instanceof auth.GoogleDriveConfigurationError) return res.status(503).json({ message: "Google Drive is not configured." });
    return res.status(500).json({ message: "Could not start Google Drive authorization." });
  }
});

router.post("/disconnect", async (req, res) => {
  try { await auth.disconnect(); return res.status(204).end(); } catch { return res.status(500).json({ message: "Could not disconnect Google Drive." }); }
});

module.exports = router;
