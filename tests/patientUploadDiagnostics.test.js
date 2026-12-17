const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { once } = require("node:events");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const Admin = require("../models/Admin");
const Customer = require("../models/Customer");
const PatientDocument = require("../models/PatientDocument");
const storage = require("../services/patientDocumentStorage");

const secret = "patient-upload-diagnostics-test-secret";
const adminId = new mongoose.Types.ObjectId().toString();
const patientId = new mongoose.Types.ObjectId().toString();
const authorization = `Bearer ${jwt.sign({ adminId, role: "admin" }, secret)}`;
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let server;
let baseUrl;

test("profile-photo metadata validates with the Mongoose 9 pre-validation hook", async () => {
  const document = new PatientDocument({
    _id: new mongoose.Types.ObjectId(),
    patientId: new mongoose.Types.ObjectId(),
    category: "profile-photo",
    originalFilename: "photo.png",
    storageProvider: "google-drive",
    driveFileId: "pending-fixture",
    mimeType: "image/png",
    fileSize: pngBytes.length,
    uploadedAt: new Date(),
    uploadedBy: new mongoose.Types.ObjectId(),
    status: "uploading",
    uploadStartedAt: new Date(),
  });

  await assert.doesNotReject(document.validate());

  const invalidDocument = new PatientDocument({
    patientId: new mongoose.Types.ObjectId(),
    category: "profile-photo",
    originalFilename: "photo.png",
    storageProvider: "google-drive",
    mimeType: "image/png",
    fileSize: pngBytes.length,
    uploadedAt: new Date(),
    status: "uploading",
  });
  await assert.rejects(invalidDocument.validate(), /Google Drive documents require a driveFileId/);
});

before(async () => {
  process.env.JWT_SECRET = secret;
  const app = express();
  app.use("/api/customers/:patientId/profile-photo", require("../routes/patientProfilePhotoRoutes"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}/api/customers`;
});

after(async () => { if (server) await new Promise(resolve => server.close(resolve)); });

function request(path, { method = "POST", body, token = authorization } = {}) {
  const headers = {}; if (token) headers.Authorization = token;
  return fetch(baseUrl + path, { method, body, headers });
}

function uploadForm() {
  const form = new FormData();
  form.append("file", new Blob([pngBytes], { type: "image/png" }), "photo.png");
  return form;
}

function setupRequest(t) {
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
  t.mock.method(Customer, "findById", () => ({ select: async () => ({ _id: patientId, deletionPending: false }) }));
  t.mock.method(Customer, "findOneAndUpdate", () => ({ select: async () => ({ _id: patientId }) }));
  t.mock.method(Customer, "updateOne", async () => ({ matchedCount: 1 }));
}

function uploadLog(logger, stage) {
  const logs = logger.mock.calls
    .map(call => JSON.parse(call.arguments[1]))
    .filter(entry => entry.event === "patient_file_upload_failure" && entry.stage === stage);
  assert.equal(logs.length, 1);
  return logs[0];
}

test("Drive API failures preserve the public 502 and log safe upstream details", async t => {
  setupRequest(t);
  t.mock.method(PatientDocument, "create", async data => data);
  t.mock.method(PatientDocument, "deleteOne", async () => ({ deletedCount: 1 }));
  t.mock.method(storage, "putPrivateDocument", async () => { throw new storage.GoogleDriveRequestError("upload-file", 403); });
  const logger = t.mock.method(console, "error", () => {});

  const response = await request(`/${patientId}/profile-photo`, { body: uploadForm() });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { message: "Could not securely store the file." });
  const log = uploadLog(logger, "storage-upload");
  assert.deepEqual({
    event: log.event,
    stage: log.stage,
    operation: log.operation,
    errorClass: log.errorClass,
    errorCode: log.errorCode,
    httpStatus: log.httpStatus,
    upstreamStatus: log.upstreamStatus,
  }, {
    event: "patient_file_upload_failure",
    stage: "storage-upload",
    operation: "upload-file",
    errorClass: "GoogleDriveRequestError",
    errorCode: "GOOGLE_DRIVE_HTTP_ERROR",
    httpStatus: 502,
    upstreamStatus: 403,
  });
  assert.equal(log.errorMessage, "Google Drive request failed.");
  assert.equal("stack" in log, false);
  assert.match(log.stackLocation, /^[A-Za-z0-9_.-]+\.js:\d+:\d+$/);
  assert.doesNotMatch(JSON.stringify(logger.mock.calls), new RegExp(patientId));
});

test("folder creation failures identify the folder operation without changing the response", async t => {
  setupRequest(t);
  t.mock.method(PatientDocument, "create", async data => data);
  t.mock.method(PatientDocument, "deleteOne", async () => ({ deletedCount: 1 }));
  t.mock.method(storage, "putPrivateDocument", async () => { throw new storage.GoogleDriveRequestError("create-folder", 404); });
  const logger = t.mock.method(console, "error", () => {});

  const response = await request(`/${patientId}/profile-photo`, { body: uploadForm() });
  assert.equal(response.status, 502);
  assert.deepEqual(uploadLog(logger, "storage-upload").operation, "create-folder");
  assert.equal(uploadLog(logger, "storage-upload").upstreamStatus, 404);
});

test("database metadata creation failures are staged and do not call storage", async t => {
  setupRequest(t);
  t.mock.method(PatientDocument, "create", async () => { throw new Error("database unavailable"); });
  const put = t.mock.method(storage, "putPrivateDocument", async () => ({ id: "not-uploaded" }));
  const logger = t.mock.method(console, "error", () => {});

  const response = await request(`/${patientId}/profile-photo`, { body: uploadForm() });
  assert.equal(response.status, 502);
  assert.equal(put.mock.callCount(), 0);
  const log = uploadLog(logger, "metadata-create");
  assert.deepEqual({
    event: log.event,
    stage: log.stage,
    operation: log.operation,
    errorClass: log.errorClass,
    errorCode: log.errorCode,
    httpStatus: log.httpStatus,
  }, {
    event: "patient_file_upload_failure",
    stage: "metadata-create",
    operation: "PatientDocument.create",
    errorClass: "Error",
    errorCode: "UNCLASSIFIED",
    httpStatus: 502,
  });
  assert.equal(log.errorMessage, "Internal operation failed.");
  assert.equal("stack" in log, false);
  assert.match(log.stackLocation, /^[A-Za-z0-9_.-]+\.js:\d+:\d+$/);
});

test("metadata TypeErrors preserve a safe message and stack location", async t => {
  setupRequest(t);
  t.mock.method(PatientDocument, "create", async () => { throw new TypeError("next is not a function"); });
  const logger = t.mock.method(console, "error", () => {});

  const response = await request(`/${patientId}/profile-photo`, { body: uploadForm() });
  assert.equal(response.status, 502);
  const log = uploadLog(logger, "metadata-create");
  assert.equal(log.errorClass, "TypeError");
  assert.equal(log.errorCode, "UNCLASSIFIED");
  assert.equal(log.errorMessage, "next is not a function");
  assert.equal("stack" in log, false);
  assert.match(log.stackLocation, /^[A-Za-z0-9_.-]+\.js:\d+:\d+$/);
  assert.doesNotMatch(JSON.stringify(logger.mock.calls), new RegExp(patientId));
});

test("metadata activation failures clean up the new file and temporary row only", async t => {
  setupRequest(t);
  t.mock.method(PatientDocument, "create", async data => data);
  t.mock.method(PatientDocument, "updateOne", async () => { throw new Error("activation unavailable"); });
  t.mock.method(PatientDocument, "deleteOne", async filter => {
    assert.equal(filter.status, "uploading");
    return { deletedCount: 1 };
  });
  t.mock.method(PatientDocument, "find", () => { throw new Error("previous photos must not be queried"); });
  t.mock.method(storage, "putPrivateDocument", async () => ({ id: "new-drive-file" }));
  const deleted = t.mock.method(storage, "deletePrivateDocument", async file => {
    assert.equal(file.driveFileId, "new-drive-file");
  });
  const logger = t.mock.method(console, "error", () => {});

  const response = await request(`/${patientId}/profile-photo`, { body: uploadForm() });
  assert.equal(response.status, 502);
  assert.equal(deleted.mock.callCount(), 1);
  assert.equal(PatientDocument.find.mock.callCount(), 0);
  const log = uploadLog(logger, "metadata-activation");
  assert.equal(log.errorCode, "UNCLASSIFIED");
  assert.equal(log.errorMessage, "Internal operation failed.");
  assert.equal("stack" in log, false);
  assert.match(log.stackLocation, /^[A-Za-z0-9_.-]+\.js:\d+:\d+$/);
});
