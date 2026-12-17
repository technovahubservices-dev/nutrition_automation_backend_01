const assert = require("node:assert/strict");
const { test } = require("node:test");
const auth = require("../services/googleDriveAuth");
const googleDrive = require("../services/googleDriveService");
const GoogleDriveConnection = require("../models/GoogleDriveConnection");
const express = require("express");
const { once } = require("node:events");
const crypto = require("node:crypto");

function encryptedRefreshToken(key, token) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString("base64url")).join(".");
}

function configureDriveForTest(t) {
  const keys = ["GOOGLE_DRIVE_ENABLED", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI", "GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY", "GOOGLE_DRIVE_ROOT_FOLDER_ID"];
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
  return Buffer.alloc(32, 12);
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
