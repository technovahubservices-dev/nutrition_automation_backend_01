const crypto = require("node:crypto");
const express = require("express");
const authMiddleware = require("../middleware/authMiddleware");
const requireActiveAdmin = require("../middleware/requireActiveAdmin");
const auth = require("../services/googleDriveAuth");

const router = express.Router();
const consumedStates = new Map();
const STATE_TTL_MS = 10 * 60 * 1000;
const APPROVED_FRONTEND_ORIGIN = "https://www.holistichealthnook.in";
const DEFAULT_FRONTEND_REDIRECT = `${APPROVED_FRONTEND_ORIGIN}/automation/patients`;

function stateSecret() {
  const secret = process.env.JWT_SECRET?.trim();
  if (!secret) throw new Error("OAuth state signing is not configured.");
  return secret;
}

function createState() {
  const payload = Buffer.from(JSON.stringify({ nonce: crypto.randomBytes(32).toString("base64url"), expiresAt: Date.now() + STATE_TTL_MS })).toString("base64url");
  const signature = crypto.createHmac("sha256", stateSecret()).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function consumeState(value) {
  if (typeof value !== "string" || value.length > 512) return false;
  const parts = value.split(".");
  if (parts.length !== 2) return false;
  const [payload, signature] = parts;
  if (!payload || !signature) return false;
  let expected;
  try { expected = crypto.createHmac("sha256", stateSecret()).update(payload).digest("base64url"); } catch { return false; }
  const actualBytes = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  if (actualBytes.length !== expectedBytes.length || !crypto.timingSafeEqual(actualBytes, expectedBytes)) return false;

  let parsed;
  try { parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return false; }
  if (!parsed?.nonce || !Number.isInteger(parsed.expiresAt) || parsed.expiresAt <= Date.now()) return false;
  for (const [state, expiresAt] of consumedStates) if (expiresAt < Date.now()) consumedStates.delete(state);
  if (consumedStates.has(value)) return false;
  consumedStates.set(value, parsed.expiresAt);
  return true;
}

function redirectWithStatus() {
  const configured = process.env.GOOGLE_OAUTH_SUCCESS_REDIRECT?.trim() || DEFAULT_FRONTEND_REDIRECT;
  const target = new URL(configured);
  if (target.protocol !== "https:" || target.origin !== APPROVED_FRONTEND_ORIGIN || target.username || target.password || target.hash) {
    throw new Error("Google OAuth success redirect is not approved.");
  }
  target.searchParams.set("googleDrive", "connected");
  return target.toString();
}

router.get("/callback", async (req, res) => {
  if (!consumeState(req.query.state) || !req.query.code || req.query.error) return res.status(400).json({ message: "Invalid or expired Google authorization request." });
  let redirect;
  try { redirect = redirectWithStatus(); } catch { return res.status(503).json({ message: "Google OAuth success redirect is not configured." }); }
  try {
    await auth.saveAuthorization(await auth.exchangeCode(req.query.code));
    return res.redirect(redirect);
  } catch (error) {
    if (error instanceof auth.GoogleDriveConfigurationError) return res.status(503).json({ message: "Google Drive is not configured." });
    if (error instanceof auth.GoogleDriveAccountMismatchError) return res.status(403).json({ message: "The approved Google account is required for secure file storage." });
    return res.status(502).json({ message: "Google Drive authorization failed." });
  }
});

router.use(authMiddleware, requireActiveAdmin);

router.get("/status", async (req, res) => {
  try { return res.json(await auth.connectionStatus()); } catch { return res.status(503).json({ message: "Google Drive connection status is unavailable." }); }
});

router.get("/authorize", (req, res) => {
  try {
    redirectWithStatus();
    const state = createState();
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
