const assert = require("node:assert/strict");
const { test } = require("node:test");
const auth = require("../services/googleDriveAuth");
const googleDrive = require("../services/googleDriveService");
const GoogleDriveConnection = require("../models/GoogleDriveConnection");
const Admin = require("../models/Admin");
const express = require("express");
const { once } = require("node:events");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");

function encryptedRefreshToken(key, token) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString("base64url")).join(".");
}

function configureDriveForTest(t) {
  const keys = ["GOOGLE_DRIVE_ENABLED", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI", "GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY", "GOOGLE_DRIVE_ROOT_FOLDER_ID", "GOOGLE_DRIVE_ACCOUNT_EMAIL", "GOOGLE_OAUTH_SUCCESS_REDIRECT", "JWT_SECRET"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  });
  process.env.GOOGLE_DRIVE_ENABLED = "true";
  process.env.GOOGLE_CLIENT_ID = "client-id";
  process.env.GOOGLE_CLIENT_SECRET = "client-secret";
  process.env.GOOGLE_REDIRECT_URI = "https://example.test/callback";
  process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 12).toString("base64");
  process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID = "root-folder-id";
  process.env.GOOGLE_DRIVE_ACCOUNT_EMAIL = "holistichealthynook@gmail.com";
  process.env.JWT_SECRET = "google-drive-test-jwt-secret";
  return Buffer.alloc(32, 12);
}

function mockConnection(t, key, token = "refresh-token", overrides = {}) {
  const connection = {
    _id: crypto.randomUUID().replaceAll("-", "").slice(0, 24),
    encryptedRefreshToken: encryptedRefreshToken(key, token),
    accountEmail: "holistichealthynook@gmail.com",
    authorizationStatus: "connected",
    ...overrides,
  };
  t.mock.method(GoogleDriveConnection, "findOne", () => ({ select: () => ({ lean: async () => connection }) }));
  return connection;
}

function mockTokenResponse(t, payload, status = 200) {
  return t.mock.method(global, "fetch", async url => {
    if (String(url).includes("oauth2.googleapis.com/token")) return new Response(JSON.stringify(payload), { status });
    return new Response(JSON.stringify({ user: { emailAddress: "holistichealthynook@gmail.com" } }), { status: 200 });
  });
}

test("Google Drive reports Not Connected without credentials and does not require startup credentials", async () => {
  const previous = {
    enabled: process.env.GOOGLE_DRIVE_ENABLED,
    clientId: process.env.GOOGLE_CLIENT_ID,
    secret: process.env.GOOGLE_CLIENT_SECRET,
    redirect: process.env.GOOGLE_REDIRECT_URI,
    key: process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY,
  };
  delete process.env.GOOGLE_DRIVE_ENABLED;
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.GOOGLE_REDIRECT_URI;
  delete process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY;
  assert.deepEqual(await auth.connectionStatus(), { configured: false, connected: false, accountEmail: null });
  for (const [key, value] of Object.entries({ GOOGLE_DRIVE_ENABLED: previous.enabled, GOOGLE_CLIENT_ID: previous.clientId, GOOGLE_CLIENT_SECRET: previous.secret, GOOGLE_REDIRECT_URI: previous.redirect, GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY: previous.key })) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("authorization URL uses the restricted drive.file scope", () => {
  process.env.GOOGLE_DRIVE_ENABLED = "true";
  process.env.GOOGLE_CLIENT_ID = "client-id";
  process.env.GOOGLE_CLIENT_SECRET = "client-secret";
  process.env.GOOGLE_REDIRECT_URI = "https://example.test/api/google-drive/callback";
  process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  const url = new URL(auth.authorizationUrl("state-value"));
  assert.equal(url.searchParams.get("scope"), auth.DRIVE_SCOPE);
  assert.equal(url.searchParams.get("state"), "state-value");
  assert.equal(url.searchParams.get("access_type"), "offline");
});

test("invalid encryption keys are rejected before OAuth or Drive calls", () => {
  const previous = process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY;
  process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY = Buffer.alloc(8, 1).toString("base64");
  assert.throws(() => auth.getConfig(), auth.GoogleDriveConfigurationError);
  process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY = previous;
});

test("GoogleDriveConnection save middleware uses Mongoose 9 compatible syntax", () => {
  const saveHooks = GoogleDriveConnection.schema.s.hooks._pres.get("save");
  assert.ok(saveHooks.some(hook => hook.fn.name === "updateTimestamp" && hook.fn.length === 0));
});

test("authorization preserves the existing encrypted refresh token when Google omits one", async t => {
  const key = configureDriveForTest(t);
  const connection = mockConnection(t, key, "stored-refresh-token");
  const update = t.mock.method(GoogleDriveConnection, "findOneAndUpdate", async (filter, changes) => {
    assert.deepEqual(filter, { provider: "google-drive" });
    assert.equal(changes.$set.encryptedRefreshToken, connection.encryptedRefreshToken);
    return connection;
  });
  mockTokenResponse(t, { access_token: "authorization-access-token", expires_in: 3600 });

  await auth.saveAuthorization({ access_token: "authorization-access-token", expires_in: 3600 });
  assert.equal(update.mock.callCount(), 1);
  auth.clearAccessTokenCache();
});

test("authorization without a refresh token fails when no stored connection exists", async t => {
  configureDriveForTest(t);
  t.mock.method(GoogleDriveConnection, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  const fetchMock = t.mock.method(global, "fetch", async () => { throw new Error("identity lookup must not run"); });

  await assert.rejects(
    auth.saveAuthorization({ access_token: "authorization-access-token", expires_in: 3600 }),
    error => error.code === "GOOGLE_REFRESH_TOKEN_MISSING",
  );
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("failed Google account identity lookup does not persist authorization", async t => {
  const key = configureDriveForTest(t);
  mockConnection(t, key);
  const update = t.mock.method(GoogleDriveConnection, "findOneAndUpdate", async () => { throw new Error("must not persist"); });
  t.mock.method(global, "fetch", async () => new Response(JSON.stringify({ error: "identity unavailable" }), { status: 503 }));

  await assert.rejects(
    auth.saveAuthorization({ access_token: "authorization-access-token", refresh_token: "new-refresh-token", expires_in: 3600 }),
    error => error.code === "GOOGLE_IDENTITY_HTTP_ERROR",
  );
  assert.equal(update.mock.callCount(), 0);
});

test("authorization rejects an account other than the configured central account", async t => {
  const key = configureDriveForTest(t);
  mockConnection(t, key);
  const update = t.mock.method(GoogleDriveConnection, "findOneAndUpdate", async () => { throw new Error("must not persist"); });
  t.mock.method(global, "fetch", async () => new Response(JSON.stringify({ user: { emailAddress: "other-account@example.test" } }), { status: 200 }));

  await assert.rejects(
    auth.saveAuthorization({ access_token: "authorization-access-token", refresh_token: "new-refresh-token", expires_in: 3600 }),
    error => error instanceof auth.GoogleDriveAccountMismatchError,
  );
  assert.equal(update.mock.callCount(), 0);
});

test("temporary token network failures preserve the stored connection", async t => {
  const key = configureDriveForTest(t);
  mockConnection(t, key);
  const deleted = t.mock.method(GoogleDriveConnection, "deleteOne", async () => ({ deletedCount: 1 }));
  const updated = t.mock.method(GoogleDriveConnection, "updateOne", async () => ({ matchedCount: 1 }));
  t.mock.method(global, "fetch", async () => { throw new Error("temporary network failure"); });
  auth.clearAccessTokenCache();

  await assert.rejects(auth.refreshAccessToken(), error => error.code === "GOOGLE_TOKEN_NETWORK_ERROR");
  assert.equal(deleted.mock.callCount(), 0);
  assert.equal(updated.mock.callCount(), 0);
});

test("decryption failures preserve the stored connection", async t => {
  configureDriveForTest(t);
  t.mock.method(GoogleDriveConnection, "findOne", () => ({ select: () => ({ lean: async () => ({ _id: "507f1f77bcf86cd799439011", encryptedRefreshToken: "not-a-valid-encrypted-token", accountEmail: "holistichealthynook@gmail.com" }) }) }));
  const deleted = t.mock.method(GoogleDriveConnection, "deleteOne", async () => ({ deletedCount: 1 }));
  auth.clearAccessTokenCache();

  await assert.rejects(auth.refreshAccessToken(), error => error.code === "GOOGLE_DRIVE_TOKEN_DECRYPTION_ERROR");
  assert.equal(deleted.mock.callCount(), 0);
});

test("configuration failures preserve the stored connection", async t => {
  const key = configureDriveForTest(t);
  mockConnection(t, key);
  process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY = Buffer.alloc(8, 1).toString("base64");
  const deleted = t.mock.method(GoogleDriveConnection, "deleteOne", async () => ({ deletedCount: 1 }));
  auth.clearAccessTokenCache();

  await assert.rejects(auth.refreshAccessToken(), error => error instanceof auth.GoogleDriveConfigurationError);
  assert.equal(deleted.mock.callCount(), 0);
});

test("Google token 429 responses preserve the stored connection", async t => {
  const key = configureDriveForTest(t);
  mockConnection(t, key);
  const deleted = t.mock.method(GoogleDriveConnection, "deleteOne", async () => ({ deletedCount: 1 }));
  t.mock.method(global, "fetch", async () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 }));
  auth.clearAccessTokenCache();

  await assert.rejects(auth.refreshAccessToken(), error => error.code === "GOOGLE_TOKEN_HTTP_ERROR" && error.status === 429);
  assert.equal(deleted.mock.callCount(), 0);
});

test("Google token 5xx responses preserve the stored connection", async t => {
  const key = configureDriveForTest(t);
  mockConnection(t, key);
  const deleted = t.mock.method(GoogleDriveConnection, "deleteOne", async () => ({ deletedCount: 1 }));
  t.mock.method(global, "fetch", async () => new Response(JSON.stringify({ error: "server_error" }), { status: 503 }));
  auth.clearAccessTokenCache();

  await assert.rejects(auth.refreshAccessToken(), error => error.code === "GOOGLE_TOKEN_HTTP_ERROR" && error.status === 503);
  assert.equal(deleted.mock.callCount(), 0);
});

test("invalid_grant marks reauthorization required without deleting the encrypted token", async t => {
  const key = configureDriveForTest(t);
  const connection = mockConnection(t, key);
  const deleted = t.mock.method(GoogleDriveConnection, "deleteOne", async () => ({ deletedCount: 1 }));
  const updated = t.mock.method(GoogleDriveConnection, "updateOne", async (filter, changes) => {
    Object.assign(connection, changes.$set);
    return { matchedCount: 1 };
  });
  t.mock.method(global, "fetch", async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }));
  auth.clearAccessTokenCache();

  await assert.rejects(auth.refreshAccessToken(), error => error.code === "GOOGLE_DRIVE_REAUTH_REQUIRED");
  assert.equal(deleted.mock.callCount(), 0);
  assert.equal(updated.mock.callCount(), 1);
  assert.equal(connection.authorizationStatus, "reauthorization-required");
  const status = await auth.connectionStatus();
  assert.equal(status.connected, false);
  assert.equal(status.reauthorizationRequired, true);
});

test("rotated refresh tokens are encrypted and used on the next refresh", async t => {
  const key = configureDriveForTest(t);
  const connection = mockConnection(t, key, "original-refresh-token");
  const updates = [];
  t.mock.method(GoogleDriveConnection, "updateOne", async (filter, changes) => {
    updates.push(changes);
    Object.assign(connection, changes.$set);
    return { matchedCount: 1 };
  });
  let refreshCalls = 0;
  t.mock.method(global, "fetch", async (url, options) => {
    if (!String(url).includes("oauth2.googleapis.com/token")) throw new Error("unexpected identity request");
    refreshCalls += 1;
    if (refreshCalls === 2) assert.match(String(options.body), /refresh_token=rotated-refresh-token/);
    return new Response(JSON.stringify({ access_token: `access-token-${refreshCalls}`, expires_in: 3600, refresh_token: refreshCalls === 1 ? "rotated-refresh-token" : undefined }), { status: 200 });
  });
  auth.clearAccessTokenCache();

  assert.equal(await auth.refreshAccessToken(), "access-token-1");
  assert.equal(updates.length, 1);
  assert.notEqual(updates[0].$set.encryptedRefreshToken, "rotated-refresh-token");
  assert.equal(updates[0].$set.encryptedRefreshToken.split(".").length, 3);
  auth.clearAccessTokenCache();
  assert.equal(await auth.refreshAccessToken(), "access-token-2");
  assert.equal(refreshCalls, 2);
});

test("concurrent refresh requests share one token exchange", async t => {
  const key = configureDriveForTest(t);
  mockConnection(t, key);
  let tokenCalls = 0;
  t.mock.method(global, "fetch", async url => {
    if (!String(url).includes("oauth2.googleapis.com/token")) throw new Error("unexpected identity request");
    tokenCalls += 1;
    await new Promise(resolve => setTimeout(resolve, 50));
    return new Response(JSON.stringify({ access_token: "shared-access-token", expires_in: 3600 }), { status: 200 });
  });
  auth.clearAccessTokenCache();

  const tokens = await Promise.all(Array.from({ length: 8 }, () => auth.refreshAccessToken({ force: true })));
  assert.deepEqual(tokens, Array(8).fill("shared-access-token"));
  assert.equal(tokenCalls, 1);
});

test("cached access tokens are refreshed after their expiry window", async t => {
  const key = configureDriveForTest(t);
  mockConnection(t, key);
  let tokenCalls = 0;
  t.mock.method(global, "fetch", async url => {
    if (!String(url).includes("oauth2.googleapis.com/token")) throw new Error("unexpected identity request");
    tokenCalls += 1;
    return new Response(JSON.stringify({ access_token: `short-lived-access-${tokenCalls}`, expires_in: 2 }), { status: 200 });
  });
  auth.clearAccessTokenCache();

  assert.equal(await auth.refreshAccessToken(), "short-lived-access-1");
  assert.equal(await auth.refreshAccessToken(), "short-lived-access-1");
  assert.equal(tokenCalls, 1);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(await auth.refreshAccessToken(), "short-lived-access-2");
  assert.equal(tokenCalls, 2);
});

test("encrypted refresh-token persistence survives auth module reinitialization", async t => {
  const key = configureDriveForTest(t);
  mockConnection(t, key, "persistent-refresh-token");
  t.mock.method(global, "fetch", async url => {
    if (!String(url).includes("oauth2.googleapis.com/token")) throw new Error("unexpected identity request");
    return new Response(JSON.stringify({ access_token: "restarted-access-token", expires_in: 3600 }), { status: 200 });
  });
  auth.clearAccessTokenCache();

  const modulePath = require.resolve("../services/googleDriveAuth");
  delete require.cache[modulePath];
  const restartedAuth = require(modulePath);
  assert.equal(await restartedAuth.refreshAccessToken(), "restarted-access-token");
  restartedAuth.clearAccessTokenCache();
});

test("signed OAuth state survives route module reinitialization and redirects only to the approved frontend", async t => {
  configureDriveForTest(t);
  process.env.GOOGLE_OAUTH_SUCCESS_REDIRECT = "https://www.holistichealthnook.in/automation/patients";
  const adminId = "507f1f77bcf86cd799439011";
  const routeAuth = require("../services/googleDriveAuth");
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
  t.mock.method(routeAuth, "exchangeCode", async code => { assert.equal(code, "authorization-code"); return { access_token: "authorization-access-token", refresh_token: "new-refresh-token", expires_in: 3600 }; });
  t.mock.method(routeAuth, "saveAuthorization", async () => {});

  const authorizeApp = express();
  const routePath = require.resolve("../routes/googleDriveRoutes");
  delete require.cache[routePath];
  authorizeApp.use("/api/google-drive", require(routePath));
  const authorizeServer = authorizeApp.listen(0, "127.0.0.1");
  await once(authorizeServer, "listening");
  t.after(() => authorizeServer.close());
  const base = `http://127.0.0.1:${authorizeServer.address().port}/api/google-drive`;
  const token = jwt.sign({ adminId, role: "admin" }, process.env.JWT_SECRET);
  const start = await fetch(`${base}/authorize`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(start.status, 200);
  const authorizationUrl = new URL((await start.json()).authorizationUrl);
  assert.equal(authorizationUrl.searchParams.get("prompt"), "consent");
  const state = authorizationUrl.searchParams.get("state");

  delete require.cache[routePath];
  const callbackApp = express();
  callbackApp.use("/api/google-drive", require(routePath));
  const callbackServer = callbackApp.listen(0, "127.0.0.1");
  await once(callbackServer, "listening");
  t.after(() => callbackServer.close());
  const callback = await fetch(`http://127.0.0.1:${callbackServer.address().port}/api/google-drive/callback?state=${encodeURIComponent(state)}&code=authorization-code`, { redirect: "manual" });
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("location"), "https://www.holistichealthnook.in/automation/patients?googleDrive=connected");
});

test("OAuth success redirects reject an unapproved origin", async t => {
  configureDriveForTest(t);
  process.env.GOOGLE_OAUTH_SUCCESS_REDIRECT = "https://unexpected.example/automation/patients";
  const adminId = "507f1f77bcf86cd799439011";
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
  const app = express();
  app.use("/api/google-drive", require("../routes/googleDriveRoutes"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const token = jwt.sign({ adminId, role: "admin" }, process.env.JWT_SECRET);
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/google-drive/authorize`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { message: "Could not start Google Drive authorization." });
});

test("disconnect revokes the refresh token and removes local authorization", async t => {
  process.env.GOOGLE_DRIVE_ENABLED = "true";
  process.env.GOOGLE_CLIENT_ID = "client-id";
  process.env.GOOGLE_CLIENT_SECRET = "client-secret";
  process.env.GOOGLE_REDIRECT_URI = "https://example.test/callback";
  process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.alloc(32, 9), iv);
  const ciphertext = Buffer.concat([cipher.update("refresh-token", "utf8"), cipher.final()]);
  const encrypted = [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString("base64url")).join(".");
  t.mock.method(GoogleDriveConnection, "findOne", () => ({ select: () => ({ lean: async () => ({ encryptedRefreshToken: encrypted }) }) }));
  const deleted = t.mock.method(GoogleDriveConnection, "deleteOne", async filter => { assert.deepEqual(filter, { provider: "google-drive" }); return { deletedCount: 1 }; });
  const revoke = t.mock.method(global, "fetch", async url => { assert.match(url, /oauth2\.googleapis\.com\/revoke/); return new Response("", { status: 200 }); });
  await auth.disconnect();
  assert.equal(revoke.mock.callCount(), 1);
  assert.equal(deleted.mock.callCount(), 1);
});

test("OAuth callback rejects unknown, expired, or error states", async t => {
  const app = express(); app.use("/api/google-drive", require("../routes/googleDriveRoutes"));
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/google-drive/callback`;
  assert.equal((await fetch(`${base}?state=unknown&code=bad`)).status, 400);
  assert.equal((await fetch(`${base}?state=unknown&error=access_denied`)).status, 400);
});

test("Drive folder lookup failures preserve a safe operation and upstream status", async t => {
  const key = configureDriveForTest(t);
  const refreshToken = encryptedRefreshToken(key, "refresh-token");
  t.mock.method(GoogleDriveConnection, "findOne", () => ({ select: () => ({ lean: async () => ({ encryptedRefreshToken: refreshToken }) }) }));
  t.mock.method(global, "fetch", async url => {
    if (String(url).includes("oauth2.googleapis.com/token")) return new Response(JSON.stringify({ access_token: "access-token" }), { status: 200 });
    return new Response(JSON.stringify({ error: "permission denied" }), { status: 403 });
  });

  await assert.rejects(
    googleDrive.uploadFile({ patientId: "fixture-patient", category: "profile-photo", filename: "photo.png", mimeType: "image/png", body: Buffer.from("image") }),
    error => {
      assert.equal(error.name, "GoogleDriveRequestError");
      assert.equal(error.code, "GOOGLE_DRIVE_HTTP_ERROR");
      assert.equal(error.operation, "find-folder");
      assert.equal(error.status, 403);
      return true;
    },
  );
});

test("Drive folder creation failures preserve the create-folder operation", async t => {
  const key = configureDriveForTest(t);
  const refreshToken = encryptedRefreshToken(key, "refresh-token");
  t.mock.method(GoogleDriveConnection, "findOne", () => ({ select: () => ({ lean: async () => ({ encryptedRefreshToken: refreshToken }) }) }));
  let driveCalls = 0;
  t.mock.method(global, "fetch", async url => {
    if (String(url).includes("oauth2.googleapis.com/token")) return new Response(JSON.stringify({ access_token: "access-token" }), { status: 200 });
    driveCalls += 1;
    if (driveCalls === 1) return new Response(JSON.stringify({ files: [] }), { status: 200 });
    return new Response(JSON.stringify({ error: "permission denied" }), { status: 403 });
  });

  await assert.rejects(
    googleDrive.uploadFile({ patientId: "fixture-patient", category: "profile-photo", filename: "photo.png", mimeType: "image/png", body: Buffer.from("image") }),
    error => {
      assert.equal(error.name, "GoogleDriveRequestError");
      assert.equal(error.operation, "create-folder");
      assert.equal(error.status, 403);
      return true;
    },
  );
});
