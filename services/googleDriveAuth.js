const crypto = require("node:crypto");
const GoogleDriveConnection = require("../models/GoogleDriveConnection");

const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

class GoogleDriveConfigurationError extends Error {
  constructor(message = "Google Drive is not configured.", options) {
    super(message, options);
    this.name = "GoogleDriveConfigurationError";
  }
}

class GoogleDriveAuthorizationError extends Error {
  constructor(message = "Google Drive authorization is unavailable.", options = {}) {
    super(message, options);
    this.name = "GoogleDriveAuthorizationError";
    if (Number.isInteger(options.status)) this.status = options.status;
    if (options.code) this.code = options.code;
    if (options.operation) this.operation = options.operation;
  }
}

function getConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const redirectUri = process.env.GOOGLE_REDIRECT_URI?.trim();
  const encryptionKey = process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY?.trim();
  const enabled = process.env.GOOGLE_DRIVE_ENABLED?.trim().toLowerCase() === "true";
  let validKey = false;
  try { validKey = Buffer.from(encryptionKey || "", "base64").length === 32; } catch { validKey = false; }
  if (!enabled || !clientId || !clientSecret || !redirectUri || !validKey) {
    throw new GoogleDriveConfigurationError();
  }
  return { clientId, clientSecret, redirectUri, encryptionKey };
}

function encryptionKey() {
  const value = getConfig().encryptionKey;
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) throw new GoogleDriveConfigurationError("Google Drive token encryption key must be a 32-byte base64 value.");
  return key;
}

function encryptRefreshToken(token) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString("base64url")).join(".");
}

function decryptRefreshToken(value) {
  try {
    const [ivText, tagText, ciphertextText] = String(value).split(".");
    const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivText, "base64url"));
    decipher.setAuthTag(Buffer.from(tagText, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertextText, "base64url")), decipher.final()]).toString("utf8");
  } catch (error) {
    throw new GoogleDriveAuthorizationError("Stored Google Drive authorization is invalid.", { cause: error, operation: "decrypt-refresh-token" });
  }
}

function authorizationUrl(state) {
  const config = getConfig();
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    access_type: "offline",
    prompt: "consent",
    scope: DRIVE_SCOPE,
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

async function tokenRequest(body, operation = "token-request") {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    throw new GoogleDriveAuthorizationError(
      "Google Drive authorization is unavailable.",
      {
        code: response.ok ? "GOOGLE_TOKEN_RESPONSE_INVALID" : "GOOGLE_TOKEN_HTTP_ERROR",
        status: response.status,
        operation,
      },
    );
  }
  return payload;
}

async function exchangeCode(code) {
  const config = getConfig();
  return tokenRequest({ code, client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri, grant_type: "authorization_code" }, "exchange-code");
}

async function refreshAccessToken() {
  const config = getConfig();
  const connection = await GoogleDriveConnection.findOne({ provider: "google-drive" }).select("+encryptedRefreshToken").lean();
  if (!connection) throw new GoogleDriveAuthorizationError("Google Drive is not connected.", { operation: "refresh-access-token" });
  try {
    const payload = await tokenRequest({ refresh_token: decryptRefreshToken(connection.encryptedRefreshToken), client_id: config.clientId, client_secret: config.clientSecret, grant_type: "refresh_token" }, "refresh-access-token");
    return payload.access_token;
  } catch (error) {
    // A revoked/expired refresh token must not remain advertised as connected.
    await GoogleDriveConnection.deleteOne({ _id: connection._id }).catch(() => {});
    throw error instanceof GoogleDriveAuthorizationError
      ? new GoogleDriveAuthorizationError("Google Drive authorization expired or was revoked. Reconnect the central account.", { cause: error, code: error.code, status: error.status, operation: error.operation || "refresh-access-token" })
      : new GoogleDriveAuthorizationError("Google Drive authorization is unavailable.", { cause: error, operation: "refresh-access-token" });
  }
}

async function saveAuthorization(tokens) {
  if (!tokens?.refresh_token) throw new GoogleDriveAuthorizationError("Google did not return a refresh token. Reconnect with consent.");
  const result = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const about = await result.json().catch(() => ({}));
  await GoogleDriveConnection.findOneAndUpdate(
    { provider: "google-drive" },
    { $set: { encryptedRefreshToken: encryptRefreshToken(tokens.refresh_token), accountEmail: about.user?.emailAddress || null, scopes: [DRIVE_SCOPE], connectedAt: new Date(), updatedAt: new Date() } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
}

async function disconnect() {
  const connection = await GoogleDriveConnection.findOne({ provider: "google-drive" }).select("+encryptedRefreshToken").lean();
  if (connection) {
    try {
      getConfig();
      const token = decryptRefreshToken(connection.encryptedRefreshToken);
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: "POST" });
    } catch {
      // Local disconnect still removes the encrypted token if remote revocation is unavailable.
    }
  }
  await GoogleDriveConnection.deleteOne({ provider: "google-drive" });
}

async function connectionStatus() {
  let configured = false;
  try { getConfig(); configured = true; } catch { /* report Not Connected without failing startup */ }
  if (!configured) return { configured: false, connected: false, accountEmail: null };
  const connection = await GoogleDriveConnection.findOne({ provider: "google-drive" }).select("accountEmail connectedAt").lean();
  return { configured: true, connected: Boolean(connection), accountEmail: connection?.accountEmail || null, connectedAt: connection?.connectedAt || null };
}

module.exports = {
  DRIVE_SCOPE,
  GoogleDriveConfigurationError,
  GoogleDriveAuthorizationError,
  getConfig,
  authorizationUrl,
  exchangeCode,
  refreshAccessToken,
  saveAuthorization,
  disconnect,
  connectionStatus,
};
