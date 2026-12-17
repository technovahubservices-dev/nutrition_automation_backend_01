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
  assert.deepEqual(uploadLog(logger, "storage-upload"), {
    event: "patient_file_upload_failure",
    stage: "storage-upload",
    operation: "upload-file",
    errorClass: "GoogleDriveRequestError",
    errorCode: "GOOGLE_DRIVE_HTTP_ERROR",
    httpStatus: 502,
    upstreamStatus: 403,
  });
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
  assert.deepEqual(uploadLog(logger, "metadata-create"), {
    event: "patient_file_upload_failure",
    stage: "metadata-create",
    operation: "PatientDocument.create",
    errorClass: "Error",
    errorCode: "UNCLASSIFIED",
    httpStatus: 502,
  });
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
  assert.equal(uploadLog(logger, "metadata-activation").errorCode, "UNCLASSIFIED");
});
