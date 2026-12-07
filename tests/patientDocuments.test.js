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

const secret = "patient-documents-local-test-secret";
const adminId = new mongoose.Types.ObjectId().toString();
const patientId = new mongoose.Types.ObjectId().toString();
const otherPatientId = new mongoose.Types.ObjectId().toString();
const documentId = new mongoose.Types.ObjectId().toString();
const authorization = "Bearer " + jwt.sign({ adminId, role: "admin" }, secret);
const pdfBytes = Buffer.from("%PDF-1.7\nlocal PDF fixture\n", "ascii");
let server;
let baseUrl;

before(async () => {
  process.env.JWT_SECRET = secret;
  const app = express();
  app.use("/api/customers/:patientId/documents", require("../routes/patientDocumentRoutes"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}/api/customers`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

function request(path, { method = "GET", body, token = authorization } = {}) {
  const headers = {};
  if (token) headers.Authorization = token;
  return fetch(baseUrl + path, { method, body, headers });
}

function uploadForm({ name = "report.pdf", type = "application/pdf", bytes = pdfBytes } = {}) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type }), name);
  return form;
}

function mockAdmin(t, active = true) {
  return t.mock.method(Admin, "exists", async filter => {
    assert.deepEqual(filter, { _id: adminId, role: "admin", active: true });
    return active ? { _id: adminId } : null;
  });
}

function mockPatient(t, id = patientId) {
  return t.mock.method(Customer, "findById", requestedId => {
    assert.equal(requestedId, id);
    return { select: async () => id ? { _id: id } : null };
  });
}

function mockUploadLease(t, id = patientId) {
  const lock = t.mock.method(Customer, "findOneAndUpdate", (filter, update) => {
    assert.equal(filter._id, id);
    assert.deepEqual(filter.deletionPending, { $ne: true });
    assert.ok(Array.isArray(filter.$or));
    assert.match(update.$set.documentOperationToken, /^[0-9a-f-]{36}$/);
    return { select: async () => ({ _id: id }) };
  });
  const unlock = t.mock.method(Customer, "updateOne", (filter, update) => {
    assert.equal(filter._id, id);
    assert.match(filter.documentOperationToken, /^[0-9a-f-]{36}$/);
    assert.deepEqual(update, { $unset: { documentOperationToken: "", documentOperationExpiresAt: "" } });
    return { matchedCount: 1 };
  });
  return { lock, unlock };
}

function documentRecord(overrides = {}) {
  return {
    _id: documentId,
    patientId,
    originalFilename: "report.pdf",
    storageKey: `patient-documents/${patientId}/safe-id.pdf`,
    mimeType: "application/pdf",
    fileSize: pdfBytes.length,
    uploadedAt: new Date("2026-12-01T10:00:00.000Z"),
    uploadedBy: adminId,
    status: "active",
    ...overrides,
  };
}

test("authorized admin uploads a PDF and stores metadata without exposing its storage key", async t => {
  mockAdmin(t);
  mockPatient(t);
  const lease = mockUploadLease(t);
  const put = t.mock.method(storage, "putPrivateDocument", async () => {});
  const create = t.mock.method(PatientDocument, "create", async data => ({ _id: documentId, ...data }));
  const activate = t.mock.method(PatientDocument, "updateOne", async filter => {
    assert.deepEqual(filter, { _id: create.mock.calls[0].arguments[0]._id, patientId, status: "uploading" });
    return { matchedCount: 1 };
  });

  const response = await request(`/${patientId}/documents`, { method: "POST", body: uploadForm({ name: "C:\\temp\\report.pdf" }) });
  assert.equal(response.status, 201);
  const { document } = await response.json();
  assert.equal(document.patientId, patientId);
  assert.equal(document.originalFilename, "report.pdf");
  assert.equal(document.mimeType, "application/pdf");
  assert.equal(document.fileSize, pdfBytes.length);
  assert.equal(document.uploadedBy, adminId);
  assert.equal(Object.hasOwn(document, "storageKey"), false);

  const [stored] = put.mock.calls[0].arguments;
  assert.match(stored.key, new RegExp(`^patient-documents/${patientId}/[0-9a-f-]+\\.pdf$`));
  assert.equal(stored.mimeType, "application/pdf");
  assert.deepEqual(stored.body, pdfBytes);
  assert.equal(create.mock.calls[0].arguments[0].storageKey, stored.key);
  assert.equal(activate.mock.callCount(), 1);
  assert.equal(lease.unlock.mock.callCount(), 1);
});

test("invalid MIME types, extensions, and PDF signatures are rejected before storage", async t => {
  mockAdmin(t);
  mockPatient(t);
  const put = t.mock.method(storage, "putPrivateDocument", async () => {});
  const create = t.mock.method(PatientDocument, "create", async data => data);

  assert.equal((await request(`/${patientId}/documents`, { method: "POST", body: uploadForm({ type: "text/plain" }) })).status, 415);
  assert.equal((await request(`/${patientId}/documents`, { method: "POST", body: uploadForm({ name: "report.txt" }) })).status, 415);
  const badSignature = await request(`/${patientId}/documents`, { method: "POST", body: uploadForm({ bytes: Buffer.from("not a PDF") }) });
  assert.equal(badSignature.status, 415);
  assert.equal(put.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 0);
});

test("oversized PDFs are rejected with 413 before private storage is called", async t => {
  mockAdmin(t);
  mockPatient(t);
  const put = t.mock.method(storage, "putPrivateDocument", async () => {});
  const { MAX_PATIENT_DOCUMENT_BYTES } = require("../models/PatientDocument");
  const response = await request(`/${patientId}/documents`, {
    method: "POST",
    body: uploadForm({ bytes: Buffer.alloc(MAX_PATIENT_DOCUMENT_BYTES + 1, 65) }),
  });
  assert.equal(response.status, 413);
  assert.equal(put.mock.callCount(), 0);
});

test("document listing is patient-specific and omits private storage identifiers", async t => {
  mockAdmin(t);
  mockPatient(t);
  const query = { sort: sort => {
    assert.deepEqual(sort, { uploadedAt: -1 });
    return { lean: async () => [documentRecord()] };
  } };
  const find = t.mock.method(PatientDocument, "find", filter => {
    assert.deepEqual(filter, { patientId, status: "active" });
    return query;
  });

  const response = await request(`/${patientId}/documents`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.documents.length, 1);
  assert.equal(Object.hasOwn(body.documents[0], "storageKey"), false);
  assert.equal(find.mock.callCount(), 1);
});

test("view streams a private PDF inline with no-store headers and scopes lookup to patient", async t => {
  mockAdmin(t);
  mockPatient(t);
  const record = documentRecord();
  const findOne = t.mock.method(PatientDocument, "findOne", filter => {
    assert.deepEqual(filter, { _id: documentId, patientId, status: "active" });
    return { select: async field => {
      assert.equal(field, "+storageKey");
      return record;
    } };
  });
  const get = t.mock.method(storage, "getPrivateDocument", async key => {
    assert.equal(key, record.storageKey);
    return pdfBytes;
  });

  const response = await request(`/${patientId}/documents/${documentId}/content`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/pdf");
  assert.match(response.headers.get("content-disposition"), /^inline;/);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdfBytes);
  assert.equal(findOne.mock.callCount(), 1);
  assert.equal(get.mock.callCount(), 1);
});

test("document IDs cannot be used across patient boundaries", async t => {
  mockAdmin(t);
  mockPatient(t, otherPatientId);
  const findOne = t.mock.method(PatientDocument, "findOne", filter => {
    assert.deepEqual(filter, { _id: documentId, patientId: otherPatientId, status: "active" });
    return { select: async () => null };
  });
  const get = t.mock.method(storage, "getPrivateDocument", async () => pdfBytes);

  const response = await request(`/${otherPatientId}/documents/${documentId}/content`);
  assert.equal(response.status, 404);
  assert.equal(findOne.mock.callCount(), 1);
  assert.equal(get.mock.callCount(), 0);
});

test("unauthorized and inactive administrators cannot list, upload, view, or delete documents", async t => {
  const noToken = "";
  for (const [path, method, body] of [
    [`/${patientId}/documents`, "GET"],
    [`/${patientId}/documents`, "POST", uploadForm()],
    [`/${patientId}/documents/${documentId}/content`, "GET"],
    [`/${patientId}/documents/${documentId}`, "DELETE"],
  ]) {
    assert.equal((await request(path, { method, body, token: noToken })).status, 401);
  }

  mockAdmin(t, false);
  mockPatient(t);
  const find = t.mock.method(PatientDocument, "find", () => ({ sort: async () => [] }));
  const response = await request(`/${patientId}/documents`);
  assert.equal(response.status, 403);
  assert.equal(find.mock.callCount(), 0);
});

test("document deletion removes the private object and scoped metadata", async t => {
  mockAdmin(t);
  mockPatient(t);
  const record = documentRecord();
  const markedDeleting = t.mock.method(PatientDocument, "findOneAndUpdate", filter => {
    assert.deepEqual(filter, { _id: documentId, patientId, status: "active" });
    return { select: async field => {
      assert.equal(field, "+storageKey");
      return record;
    } };
  });
  const removeStorage = t.mock.method(storage, "deletePrivateDocument", async key => assert.equal(key, record.storageKey));
  const removeMetadata = t.mock.method(PatientDocument, "deleteOne", async filter => {
    assert.deepEqual(filter, { _id: documentId, patientId, status: "deleting" });
  });

  const response = await request(`/${patientId}/documents/${documentId}`, { method: "DELETE" });
  assert.equal(response.status, 204);
  assert.equal(markedDeleting.mock.callCount(), 1);
  assert.equal(removeStorage.mock.callCount(), 1);
  assert.equal(removeMetadata.mock.callCount(), 1);
});

test("document deletion cannot cross patient boundaries", async t => {
  mockAdmin(t);
  mockPatient(t, otherPatientId);
  const lookup = t.mock.method(PatientDocument, "findOneAndUpdate", () => ({ select: async () => null }));
  const retryLookup = t.mock.method(PatientDocument, "findOne", () => ({ select: async () => null }));
  const removeStorage = t.mock.method(storage, "deletePrivateDocument", async () => {});

  const response = await request(`/${otherPatientId}/documents/${documentId}`, { method: "DELETE" });
  assert.equal(response.status, 404);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(retryLookup.mock.callCount(), 1);
  assert.equal(removeStorage.mock.callCount(), 0);
});

test("upload fails clearly when private storage is not configured", async t => {
  mockAdmin(t);
  mockPatient(t);
  mockUploadLease(t);
  t.mock.method(storage, "putPrivateDocument", async () => { throw new storage.StorageConfigurationError(); });
  t.mock.method(storage, "deletePrivateDocument", async () => { throw new storage.StorageConfigurationError(); });
  const create = t.mock.method(PatientDocument, "create", async data => data);
  const activate = t.mock.method(PatientDocument, "updateOne", async () => ({ matchedCount: 1 }));

  const response = await request(`/${patientId}/documents`, { method: "POST", body: uploadForm() });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { message: "Secure document storage is not configured." });
  assert.equal(create.mock.callCount(), 1);
  assert.equal(activate.mock.callCount(), 0);
});
