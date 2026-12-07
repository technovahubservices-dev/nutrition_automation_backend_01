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

const secret = "patient-files-local-test-secret";
const adminId = new mongoose.Types.ObjectId().toString();
const patientId = new mongoose.Types.ObjectId().toString();
const otherPatientId = new mongoose.Types.ObjectId().toString();
const documentId = new mongoose.Types.ObjectId().toString();
const authorization = `Bearer ${jwt.sign({ adminId, role: "admin" }, secret)}`;
const pdfBytes = Buffer.from("%PDF-1.7\nlocal PDF fixture\n", "ascii");
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let server;
let baseUrl;

before(async () => {
  process.env.JWT_SECRET = secret;
  const app = express();
  app.use("/api/customers/:patientId/documents", require("../routes/patientDocumentRoutes"));
  app.use("/api/customers/:patientId/profile-photo", require("../routes/patientProfilePhotoRoutes"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}/api/customers`;
});
after(async () => { if (server) await new Promise(resolve => server.close(resolve)); });

function request(path, { method = "GET", body, token = authorization } = {}) {
  const headers = {}; if (token) headers.Authorization = token;
  return fetch(baseUrl + path, { method, body, headers });
}
function uploadForm({ name = "report.pdf", type = "application/pdf", bytes = pdfBytes } = {}) {
  const form = new FormData(); form.append("file", new Blob([bytes], { type }), name); return form;
}
function mockAdmin(t, active = true) { t.mock.method(Admin, "exists", async () => active ? { _id: adminId } : null); }
function mockPatient(t, id = patientId) { t.mock.method(Customer, "findById", requestedId => ({ select: async () => requestedId === id ? { _id: id, deletionPending: false } : null })); }
function mockLease(t) {
  t.mock.method(Customer, "findOneAndUpdate", () => ({ select: async () => ({ _id: patientId }) }));
  t.mock.method(Customer, "updateOne", async () => ({ matchedCount: 1 }));
}

test("authorized admin uploads a PDF and stores only Drive metadata", async t => {
  mockAdmin(t); mockPatient(t); mockLease(t);
  const put = t.mock.method(storage, "putPrivateDocument", async args => { assert.equal(args.patientId, patientId); assert.equal(args.category, "document"); return { id: "drive-file-1" }; });
  t.mock.method(PatientDocument, "create", async data => ({ _id: documentId, ...data }));
  t.mock.method(PatientDocument, "updateOne", async () => ({ matchedCount: 1 }));
  const response = await request(`/${patientId}/documents`, { method: "POST", body: uploadForm() });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.document.storageProvider, "google-drive");
  assert.equal(Object.hasOwn(body.document, "driveFileId"), false);
  assert.equal(put.mock.callCount(), 1);
});

test("validates image signatures and file types before Drive", async t => {
  mockAdmin(t); mockPatient(t);
  const put = t.mock.method(storage, "putPrivateDocument", async () => ({ id: "never" }));
  assert.equal((await request(`/${patientId}/documents`, { method: "POST", body: uploadForm({ name: "x.txt", type: "text/plain" }) })).status, 415);
  assert.equal((await request(`/${patientId}/documents`, { method: "POST", body: uploadForm({ name: "x.png", type: "image/png", bytes: Buffer.from("not-png") }) })).status, 415);
  assert.equal(put.mock.callCount(), 0);
});

test("lists only this patient's documents and omits Drive IDs", async t => {
  mockAdmin(t); mockPatient(t);
  const record = { _id: documentId, patientId, category: "document", storageProvider: "google-drive", driveFileId: "drive-file-1", originalFilename: "report.pdf", mimeType: "application/pdf", fileSize: pdfBytes.length, uploadedAt: new Date() };
  t.mock.method(PatientDocument, "find", filter => { assert.deepEqual(filter, { patientId, category: "document", status: "active" }); return { sort: () => ({ lean: async () => [record] }) }; });
  const response = await request(`/${patientId}/documents`);
  assert.equal(response.status, 200); const body = await response.json();
  assert.equal(body.documents.length, 1); assert.equal(Object.hasOwn(body.documents[0], "driveFileId"), false);
});

test("preview and download are private, scoped, and no-store", async t => {
  mockAdmin(t); mockPatient(t);
  const record = { _id: documentId, patientId, category: "document", driveFileId: "drive-file-1", originalFilename: "report.pdf", mimeType: "application/pdf", fileSize: pdfBytes.length };
  t.mock.method(PatientDocument, "findOne", filter => { assert.equal(filter.patientId, patientId); return { select: async () => record }; });
  t.mock.method(storage, "getPrivateDocument", async file => { assert.equal(file.driveFileId, "drive-file-1"); return { body: pdfBytes }; });
  const preview = await request(`/${patientId}/documents/${documentId}/content`);
  assert.equal(preview.status, 200); assert.equal(preview.headers.get("cache-control"), "private, no-store"); assert.equal(await preview.text(), pdfBytes.toString());
  const download = await request(`/${patientId}/documents/${documentId}/download`);
  assert.match(download.headers.get("content-disposition"), /^attachment/);
  const crossPatient = await request(`/${otherPatientId}/documents/${documentId}/content`);
  assert.equal(crossPatient.status, 404);
});

test("legacy S3 metadata remains viewable and deletable without Drive IDs", async t => {
  mockAdmin(t); mockPatient(t);
  const legacy = { _id: documentId, patientId, category: "document", storageProvider: "s3", storageKey: "patients/legacy/report.pdf", originalFilename: "report.pdf", mimeType: "application/pdf", fileSize: pdfBytes.length };
  t.mock.method(PatientDocument, "findOne", () => ({ select: async () => legacy }));
  t.mock.method(storage, "getPrivateDocument", async file => { assert.equal(file.storageKey, legacy.storageKey); return { body: pdfBytes }; });
  const preview = await request(`/${patientId}/documents/${documentId}/content`);
  assert.equal(preview.status, 200); assert.equal(await preview.text(), pdfBytes.toString());
  t.mock.method(PatientDocument, "findOneAndUpdate", () => ({ select: async () => ({ ...legacy, status: "deleting" }) }));
  t.mock.method(storage, "deletePrivateDocument", async file => assert.equal(file.storageKey, legacy.storageKey));
  t.mock.method(PatientDocument, "deleteOne", async () => ({ deletedCount: 1 }));
  assert.equal((await request(`/${patientId}/documents/${documentId}`, { method: "DELETE" })).status, 204);
});

test("profile photos support upload, private retrieval, and removal", async t => {
  mockAdmin(t); mockPatient(t); mockLease(t);
  t.mock.method(storage, "putPrivateDocument", async args => { assert.equal(args.category, "profile-photo"); return { id: "photo-drive-id" }; });
  t.mock.method(PatientDocument, "create", async data => ({ _id: documentId, ...data }));
  t.mock.method(PatientDocument, "updateOne", async () => ({ matchedCount: 1 }));
  t.mock.method(PatientDocument, "find", () => ({ select: () => ({ lean: async () => [] }) }));
  const upload = await request(`/${patientId}/profile-photo`, { method: "POST", body: uploadForm({ name: "photo.png", type: "image/png", bytes: pngBytes }) });
  assert.equal(upload.status, 201);
  const photo = { _id: documentId, patientId, category: "profile-photo", driveFileId: "photo-drive-id", mimeType: "image/png", originalFilename: "photo.png" };
  t.mock.method(PatientDocument, "findOne", () => ({ sort: () => ({ select: async () => photo }) }));
  t.mock.method(storage, "getPrivateDocument", async () => ({ body: pngBytes }));
  const view = await request(`/${patientId}/profile-photo/content`); assert.equal(view.status, 200); assert.equal(view.headers.get("cache-control"), "private, no-store");
  t.mock.method(PatientDocument, "findOneAndUpdate", () => ({ select: async () => ({ ...photo, status: "deleting" }) }));
  t.mock.method(storage, "deletePrivateDocument", async file => assert.equal(file.driveFileId, "photo-drive-id"));
  t.mock.method(PatientDocument, "deleteOne", async () => ({ deletedCount: 1 }));
  assert.equal((await request(`/${patientId}/profile-photo`, { method: "DELETE" })).status, 204);
});

test("unauthorized admins cannot access patient files", async t => {
  mockAdmin(t, false);
  assert.equal((await request(`/${patientId}/documents`, { token: authorization })).status, 403);
  assert.equal((await request(`/${patientId}/documents`, { token: null })).status, 401);
});
