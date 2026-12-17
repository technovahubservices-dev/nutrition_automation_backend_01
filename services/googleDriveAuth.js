const crypto = require("node:crypto");
const GoogleDriveConnection = require("../models/GoogleDriveConnection");

const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_CENTRAL_ACCOUNT_EMAIL = "holistichealthynook@gmail.com";
const ACCESS_TOKEN_REFRESH_SKEW_MS = 60 * 1000;

let accessTokenCache;
let refreshInFlight;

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

class GoogleDriveAccountMismatchError extends GoogleDriveAuthorizationError {
  constructor(options = {}) {
    super("The authorized Google account is not approved for secure file storage.", {
      ...options,
      code: "GOOGLE_DRIVE_ACCOUNT_MISMATCH",
      operation: options.operation || "verify-account-identity",
      status: 403,
    });
    this.name = "GoogleDriveAccountMismatchError";
  }
}

function normalizeAccountEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function validAccountEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function getConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const redirectUri = process.env.GOOGLE_REDIRECT_URI?.trim();
  const encryptionKey = process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY?.trim();
  const configuredAccountEmail = normalizeAccountEmail(process.env.GOOGLE_DRIVE_ACCOUNT_EMAIL);
  const centralAccountEmail = configuredAccountEmail || DEFAULT_CENTRAL_ACCOUNT_EMAIL;
  const enabled = process.env.GOOGLE_DRIVE_ENABLED?.trim().toLowerCase() === "true";
  let validKey = false;
  try { validKey = Buffer.from(encryptionKey || "", "base64").length === 32; } catch { validKey = false; }
  if (!enabled || !clientId || !clientSecret || !redirectUri || !validKey || !validAccountEmail(centralAccountEmail)) {
    throw new GoogleDriveConfigurationError();
  }
  return { clientId, clientSecret, redirectUri, encryptionKey, centralAccountEmail };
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
    throw new GoogleDriveAuthorizationError("Stored Google Drive authorization is invalid.", { cause: error, code: "GOOGLE_DRIVE_TOKEN_DECRYPTION_ERROR", operation: "decrypt-refresh-token" });
  }
}

function cacheAccessToken(accessToken, expiresIn) {
  const lifetimeMs = Number(expiresIn) * 1000;
  if (typeof accessToken !== "string" || !accessToken || !Number.isFinite(lifetimeMs) || lifetimeMs <= 0) {
    accessTokenCache = undefined;
    return;
  }
  accessTokenCache = {
    accessToken,
    expiresAt: Date.now() + Math.max(1000, lifetimeMs - ACCESS_TOKEN_REFRESH_SKEW_MS),
  };
}

function clearAccessTokenCache() {
  accessTokenCache = undefined;
}

function cachedAccessToken(force = false) {
  if (force || !accessTokenCache || accessTokenCache.expiresAt <= Date.now()) return null;
  return accessTokenCache.accessToken;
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
  let response;
  try {
    response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    });
  } catch (error) {
    throw new GoogleDriveAuthorizationError("Google Drive authorization is temporarily unavailable.", { cause: error, code: "GOOGLE_TOKEN_NETWORK_ERROR", operation });
  }
  const payload = await response.json().catch(() => ({}));
  const providerCode = typeof payload.error === "string" ? payload.error.toLowerCase() : "";
  if (!response.ok || !payload.access_token) {
    throw new GoogleDriveAuthorizationError(
      "Google Drive authorization is unavailable.",
      {
        code: providerCode === "invalid_grant" ? "invalid_grant" : response.ok ? "GOOGLE_TOKEN_RESPONSE_INVALID" : "GOOGLE_TOKEN_HTTP_ERROR",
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

function isPermanentRefreshFailure(error) {
  return error?.code === "invalid_grant";
}

async function markReauthorizationRequired(connectionId) {
  await GoogleDriveConnection.updateOne(
    { _id: connectionId, provider: "google-drive" },
    { $set: { authorizationStatus: "reauthorization-required", updatedAt: new Date() } },
  ).catch(() => {});
}

async function persistRotatedRefreshToken(connectionId, refreshToken) {
  try {
    const result = await GoogleDriveConnection.updateOne(
      { _id: connectionId, provider: "google-drive" },
      { $set: { encryptedRefreshToken: encryptRefreshToken(refreshToken), authorizationStatus: "connected", updatedAt: new Date() } },
    );
    if (result?.matchedCount !== undefined && result.matchedCount !== 1) throw new Error("Google Drive connection was not found.");
  } catch (error) {
    throw new GoogleDriveAuthorizationError("Google Drive authorization could not be persisted.", { cause: error, code: "GOOGLE_TOKEN_PERSISTENCE_ERROR", operation: "persist-refresh-token" });
  }
}

async function refreshAccessTokenOnce() {
  const config = getConfig();
  const connection = await GoogleDriveConnection.findOne({ provider: "google-drive" }).select("+encryptedRefreshToken").lean();
  if (!connection) throw new GoogleDriveAuthorizationError("Google Drive is not connected.", { operation: "refresh-access-token" });
  if (connection.authorizationStatus === "reauthorization-required") {
    throw new GoogleDriveAuthorizationError("Google Drive authorization has expired or was revoked. Reconnect the central account.", { code: "GOOGLE_DRIVE_REAUTH_REQUIRED", status: 401, operation: "refresh-access-token" });
  }
  if (connection.accountEmail && normalizeAccountEmail(connection.accountEmail) !== config.centralAccountEmail) {
    throw new GoogleDriveAccountMismatchError({ operation: "refresh-access-token" });
  }

  const refreshToken = decryptRefreshToken(connection.encryptedRefreshToken);
  let payload;
  try {
    payload = await tokenRequest({ refresh_token: refreshToken, client_id: config.clientId, client_secret: config.clientSecret, grant_type: "refresh_token" }, "refresh-access-token");
  } catch (error) {
    if (isPermanentRefreshFailure(error)) {
      clearAccessTokenCache();
      await markReauthorizationRequired(connection._id);
      throw new GoogleDriveAuthorizationError("Google Drive authorization has expired or was revoked. Reconnect the central account.", { cause: error, code: "GOOGLE_DRIVE_REAUTH_REQUIRED", status: 401, operation: "refresh-access-token" });
    }
    throw error;
  }

  if (payload.refresh_token) await persistRotatedRefreshToken(connection._id, payload.refresh_token);
  cacheAccessToken(payload.access_token, payload.expires_in);
  return payload.access_token;
}

async function refreshAccessToken({ force = false } = {}) {
  const cached = cachedAccessToken(force);
  if (cached) return cached;
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = refreshAccessTokenOnce().finally(() => { refreshInFlight = undefined; });
  return refreshInFlight;
}

async function verifyAccountIdentity(accessToken) {
  if (typeof accessToken !== "string" || !accessToken) {
    throw new GoogleDriveAuthorizationError("Google Drive authorization is unavailable.", { code: "GOOGLE_IDENTITY_RESPONSE_INVALID", operation: "verify-account-identity" });
  }
  let result;
  try {
    result = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch (error) {
    throw new GoogleDriveAuthorizationError("Google Drive account verification is temporarily unavailable.", { cause: error, code: "GOOGLE_IDENTITY_NETWORK_ERROR", operation: "verify-account-identity" });
  }
  const about = await result.json().catch(() => ({}));
  if (!result.ok || !about.user?.emailAddress) {
    throw new GoogleDriveAuthorizationError("Google Drive account verification failed.", { code: "GOOGLE_IDENTITY_HTTP_ERROR", status: result.status, operation: "verify-account-identity" });
  }
  return normalizeAccountEmail(about.user.emailAddress);
}

async function saveAuthorization(tokens) {
  const config = getConfig();
  const existing = await GoogleDriveConnection.findOne({ provider: "google-drive" }).select("+encryptedRefreshToken").lean();
  const newRefreshToken = typeof tokens?.refresh_token === "string" && tokens.refresh_token ? tokens.refresh_token : null;
  if (!newRefreshToken && existing?.authorizationStatus === "reauthorization-required") {
    throw new GoogleDriveAuthorizationError("Google did not return a refresh token. Reconnect with consent.", { code: "GOOGLE_REFRESH_TOKEN_MISSING", operation: "exchange-code" });
  }
  const encryptedRefreshToken = newRefreshToken ? encryptRefreshToken(newRefreshToken) : existing?.encryptedRefreshToken;
  if (!encryptedRefreshToken) throw new GoogleDriveAuthorizationError("Google did not return a refresh token. Reconnect with consent.", { code: "GOOGLE_REFRESH_TOKEN_MISSING", operation: "exchange-code" });
  if (!newRefreshToken) decryptRefreshToken(encryptedRefreshToken);

  const accountEmail = await verifyAccountIdentity(tokens?.access_token);
  if (accountEmail !== config.centralAccountEmail) throw new GoogleDriveAccountMismatchError();

  await GoogleDriveConnection.findOneAndUpdate(
    { provider: "google-drive" },
    { $set: { encryptedRefreshToken, accountEmail, scopes: [DRIVE_SCOPE], authorizationStatus: "connected", connectedAt: new Date(), updatedAt: new Date() } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  clearAccessTokenCache();
  cacheAccessToken(tokens.access_token, tokens.expires_in);
}

async function disconnect() {
  try {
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
  } finally {
    clearAccessTokenCache();
  }
}

async function connectionStatus() {
  let config;
  try { config = getConfig(); } catch { return { configured: false, connected: false, accountEmail: null }; }
  const connection = await GoogleDriveConnection.findOne({ provider: "google-drive" }).select("accountEmail connectedAt authorizationStatus +encryptedRefreshToken").lean();
  if (!connection) return { configured: true, connected: false, accountEmail: null, connectedAt: null };

  const accountEmail = normalizeAccountEmail(connection.accountEmail);
  const accountMatches = !accountEmail || accountEmail === config.centralAccountEmail;
  let tokenDecryptable = false;
  try { decryptRefreshToken(connection.encryptedRefreshToken); tokenDecryptable = true; } catch { tokenDecryptable = false; }
  const reauthorizationRequired = connection.authorizationStatus === "reauthorization-required";
  return {
    configured: true,
    connected: tokenDecryptable && accountMatches && !reauthorizationRequired,
    accountEmail: accountMatches ? connection.accountEmail || null : null,
    connectedAt: connection.connectedAt || null,
    reauthorizationRequired,
  };
}

module.exports = {
  DRIVE_SCOPE,
  GoogleDriveConfigurationError,
  GoogleDriveAuthorizationError,
  GoogleDriveAccountMismatchError,
  getConfig,
  authorizationUrl,
  exchangeCode,
  refreshAccessToken,
  saveAuthorization,
  disconnect,
  connectionStatus,
  clearAccessTokenCache,
};
