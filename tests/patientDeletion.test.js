const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { once } = require("node:events");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const Admin = require("../models/Admin");
const Customer = require("../models/Customer");
const PatientDocument = require("../models/PatientDocument");
const PatientDeletionJob = require("../models/PatientDeletionJob");
const storage = require("../services/patientDocumentStorage");
const { cleanDeletingDocuments, processPendingPatientDeletions } = require("../services/patientDeletionCleanup");

const secret = "patient-delete-local-test-secret";
const adminId = new mongoose.Types.ObjectId().toString();
const patientId = new mongoose.Types.ObjectId().toString();
const documentId = new mongoose.Types.ObjectId().toString();
let server;
let baseUrl;

before(async () => {
  process.env.JWT_SECRET = secret;
  const app = express();
  app.use(express.json());
  app.use("/api/customers", require("../routes/customerRoutes"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}/api/customers`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

const authorization = "Bearer " + jwt.sign({ adminId, role: "admin" }, secret);

function request(path, method = "DELETE") {
  return fetch(baseUrl + path, { method, headers: { Authorization: authorization } });
}

function mockAdmin(t) {
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
}

function chain(value) {
  return { select: async () => value, lean() { return this; } };
}

test("patient deletion queues document cleanup and hides the patient pending retries", async t => {
  mockAdmin(t);
  const patient = { _id: patientId, deletionPending: false };
  t.mock.method(Customer, "findById", () => chain(patient));
  t.mock.method(PatientDocument, "find", filter => {
    assert.deepEqual(filter, { patientId, status: { $in: ["uploading", "active", "deleting"] } });
    return {
      select(field) {
        assert.equal(field, "+storageKey");
        return { lean: async () => [{ _id: documentId, storageKey: `patient-documents/${patientId}/saved.pdf` }] };
      },
    };
  });
  let createdJob;
  t.mock.method(PatientDeletionJob, "create", async data => {
    createdJob = { _id: new mongoose.Types.ObjectId(), ...data };
    return createdJob;
  });
  const markPatient = t.mock.method(Customer, "findOneAndUpdate", (filter, update) => {
    assert.equal(filter._id, patientId);
    assert.deepEqual(filter.deletionPending, { $ne: true });
    assert.ok(Array.isArray(filter.$or));
    assert.equal(update.$set.deletionPending, true);
    assert.equal(update.$set.active, false);
    return chain({ _id: patientId, deletionPending: true });
  });
  const markDocuments = t.mock.method(PatientDocument, "updateMany", async (filter, update) => {
    assert.deepEqual(filter, { patientId, status: "active" });
    assert.deepEqual(update, { $set: { status: "deleting" } });
  });
  const queueJob = t.mock.method(PatientDeletionJob, "updateOne", async (filter, update) => {
    assert.equal(filter._id, createdJob._id);
    assert.equal(update.$set.status, "pending");
  });
  const deleteStorage = t.mock.method(storage, "deletePrivateDocument", async () => {
    assert.fail("The HTTP request must enqueue cleanup instead of deleting inline.");
  });

  const response = await request(`/${patientId}`);
  assert.equal(response.status, 202);
  assert.match((await response.json()).message, /queued/);
  assert.deepEqual(createdJob.storageKeys, [`patient-documents/${patientId}/saved.pdf`]);
  assert.equal(markPatient.mock.callCount(), 1);
  assert.equal(markDocuments.mock.callCount(), 1);
  assert.equal(queueJob.mock.callCount(), 1);
  assert.equal(deleteStorage.mock.callCount(), 0);
});

test("a patient with an active document upload is not partially deleted", async t => {
  mockAdmin(t);
  const patient = { _id: patientId, deletionPending: false };
  let patientLookupCount = 0;
  const currentPatient = t.mock.method(Customer, "findById", () => {
    patientLookupCount += 1;
    return chain(patientLookupCount === 1 ? patient : {
      _id: patientId,
      deletionPending: false,
      documentOperationExpiresAt: new Date(Date.now() + 60_000),
    });
  });
  t.mock.method(PatientDocument, "find", () => ({ select: () => ({ lean: async () => [] }) }));
  t.mock.method(PatientDeletionJob, "create", async data => ({ _id: new mongoose.Types.ObjectId(), ...data }));
  const markPatient = t.mock.method(Customer, "findOneAndUpdate", () => chain(null));
  t.mock.method(PatientDeletionJob, "deleteOne", async () => ({ deletedCount: 1 }));

  const response = await request(`/${patientId}`);
  assert.equal(response.status, 409);
  assert.equal(markPatient.mock.callCount(), 1);
  assert.equal(currentPatient.mock.callCount(), 2);
});

test("partial S3 failure keeps the patient and metadata pending, then retries cleanup", async t => {
  const job = {
    _id: new mongoose.Types.ObjectId(),
    patientId,
    status: "pending",
    storageKeys: [`patient-documents/${patientId}/one.pdf`, `patient-documents/${patientId}/two.pdf`],
    attemptCount: 0,
  };
  t.mock.method(PatientDeletionJob, "find", () => ({
    sort() { return this; },
    limit: async () => [job],
  }));
  t.mock.method(PatientDocument, "find", () => ({
    select() { return this; },
    limit: async () => [],
  }));
  let failedOnce = false;
  const deletedKeys = [];
  t.mock.method(storage, "deletePrivateDocument", async key => {
    if (key.endsWith("two.pdf") && !failedOnce) {
      failedOnce = true;
      throw new Error("simulated transient storage failure");
    }
    deletedKeys.push(key);
  });
  t.mock.method(PatientDeletionJob, "updateOne", async (filter, update) => {
    assert.equal(filter._id, job._id);
    if (update.$pull?.storageKeys) {
      job.storageKeys = job.storageKeys.filter(key => key !== update.$pull.storageKeys);
      return { modifiedCount: 1 };
    }
    job.attemptCount = update.$set.attemptCount;
    job.nextAttemptAt = update.$set.nextAttemptAt;
    job.lastError = update.$set.lastError;
    return { modifiedCount: 1 };
  });
  const removeDocuments = t.mock.method(PatientDocument, "deleteMany", async () => ({ deletedCount: 1 }));
  const removePatient = t.mock.method(Customer, "deleteOne", async () => ({ deletedCount: 1 }));
  const removeJob = t.mock.method(PatientDeletionJob, "deleteOne", async () => ({ deletedCount: 1 }));

  await processPendingPatientDeletions();
  assert.deepEqual(job.storageKeys, [`patient-documents/${patientId}/two.pdf`]);
  assert.equal(job.attemptCount, 1);
  assert.equal(job.lastError, "Patient document cleanup failed.");
  assert.equal(removeDocuments.mock.callCount(), 0);
  assert.equal(removePatient.mock.callCount(), 0);
  assert.equal(removeJob.mock.callCount(), 0);

  // Make the retry eligible without waiting for its backoff timer.
  await processPendingPatientDeletions();
  assert.deepEqual(job.storageKeys, []);
  assert.deepEqual(deletedKeys, [
    `patient-documents/${patientId}/one.pdf`,
    `patient-documents/${patientId}/two.pdf`,
  ]);
  assert.equal(removeDocuments.mock.callCount(), 1);
  assert.equal(removePatient.mock.callCount(), 1);
  assert.equal(removeJob.mock.callCount(), 1);
});

test("prepared cleanup jobs are discarded without deleting files if patient marking never happened", async t => {
  const job = { _id: new mongoose.Types.ObjectId(), patientId, status: "prepared", storageKeys: ["must-stay.pdf"] };
  t.mock.method(PatientDeletionJob, "find", () => ({ sort() { return this; }, limit: async () => [job] }));
  t.mock.method(PatientDocument, "find", () => ({ select() { return this; }, limit: async () => [] }));
  t.mock.method(Customer, "findById", () => chain({ _id: patientId, deletionPending: false }));
  const removeJob = t.mock.method(PatientDeletionJob, "deleteOne", async filter => {
    assert.deepEqual(filter, { _id: job._id, status: "prepared" });
  });
  const deleteStorage = t.mock.method(storage, "deletePrivateDocument", async () => {
    assert.fail("An uncommitted cleanup job must not delete files.");
  });

  await processPendingPatientDeletions();
  assert.equal(removeJob.mock.callCount(), 1);
  assert.equal(deleteStorage.mock.callCount(), 0);
});

test("a prepared job resumes after the patient was marked but the request failed midway", async t => {
  const key = `patient-documents/${patientId}/saved.pdf`;
  const job = { _id: new mongoose.Types.ObjectId(), patientId, status: "prepared", storageKeys: [key] };
  t.mock.method(PatientDeletionJob, "find", () => ({ sort() { return this; }, limit: async () => [job] }));
  t.mock.method(PatientDocument, "find", () => ({ select() { return this; }, limit: async () => [] }));
  t.mock.method(Customer, "findById", () => chain({ _id: patientId, deletionPending: true }));
  const markDocuments = t.mock.method(PatientDocument, "updateMany", async filter => {
    assert.deepEqual(filter, { patientId, status: "active" });
  });
  const deleteObject = t.mock.method(storage, "deletePrivateDocument", async requestedKey => assert.equal(requestedKey, key));
  t.mock.method(PatientDeletionJob, "updateOne", async (_filter, update) => {
    if (update.$set?.status) job.status = update.$set.status;
    if (update.$pull?.storageKeys) job.storageKeys = job.storageKeys.filter(storedKey => storedKey !== update.$pull.storageKeys);
    return { modifiedCount: 1 };
  });
  const removeDocuments = t.mock.method(PatientDocument, "deleteMany", async filter => assert.deepEqual(filter, { patientId }));
  const removePatient = t.mock.method(Customer, "deleteOne", async filter => {
    assert.deepEqual(filter, { _id: patientId, deletionPending: true });
    return { deletedCount: 1 };
  });
  const removeJob = t.mock.method(PatientDeletionJob, "deleteOne", async () => ({ deletedCount: 1 }));

  await processPendingPatientDeletions();
  assert.equal(job.status, "pending");
  assert.deepEqual(job.storageKeys, []);
  assert.equal(markDocuments.mock.callCount(), 1);
  assert.equal(deleteObject.mock.callCount(), 1);
  assert.equal(removeDocuments.mock.callCount(), 1);
  assert.equal(removePatient.mock.callCount(), 1);
  assert.equal(removeJob.mock.callCount(), 1);
});

test("a failed individual document metadata delete is retried without exposing the deleting row", async t => {
  const document = {
    _id: documentId,
    patientId,
    storageKey: `patient-documents/${patientId}/deleted.pdf`,
    status: "deleting",
  };
  t.mock.method(PatientDocument, "find", filter => {
    assert.deepEqual(filter, { status: "deleting" });
    return { select() { return this; }, limit: async () => [document] };
  });
  const deletedObjects = [];
  t.mock.method(storage, "deletePrivateDocument", async key => deletedObjects.push(key));
  let failOnce = true;
  const deleteMetadata = t.mock.method(PatientDocument, "deleteOne", async filter => {
    assert.deepEqual(filter, { _id: documentId, status: "deleting" });
    if (failOnce) {
      failOnce = false;
      throw new Error("simulated MongoDB cleanup failure");
    }
    return { deletedCount: 1 };
  });

  await cleanDeletingDocuments();
  assert.equal(deleteMetadata.mock.callCount(), 1);
  await cleanDeletingDocuments();
  assert.equal(deleteMetadata.mock.callCount(), 2);
  assert.deepEqual(deletedObjects, [document.storageKey, document.storageKey]);
});
