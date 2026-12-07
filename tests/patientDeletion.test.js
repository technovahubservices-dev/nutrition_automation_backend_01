const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const PatientDocument = require("../models/PatientDocument");
const PatientDeletionJob = require("../models/PatientDeletionJob");
const Customer = require("../models/Customer");
const storage = require("../services/patientDocumentStorage");
const { cleanDeletingDocuments, processPendingPatientDeletions } = require("../services/patientDeletionCleanup");

const patientId = new mongoose.Types.ObjectId();

test("deletion cleanup removes Drive files before patient metadata", async t => {
  const job = { _id: new mongoose.Types.ObjectId(), patientId, status: "pending", driveFileIds: ["drive-one", "drive-two"], attemptCount: 0 };
  t.mock.method(PatientDeletionJob, "find", () => ({ sort() { return this; }, limit: async () => [job] }));
  t.mock.method(PatientDeletionJob, "updateOne", async (filter, update) => {
    if (update.$pull?.driveFileIds) job.driveFileIds = job.driveFileIds.filter(id => id !== update.$pull.driveFileIds);
    return { modifiedCount: 1 };
  });
  t.mock.method(PatientDocument, "find", () => ({ select() { return this; }, limit: async () => [] }));
  const deleted = [];
  t.mock.method(storage, "deletePrivateDocument", async file => deleted.push(file.driveFileId));
  const metadataDelete = t.mock.method(PatientDocument, "deleteMany", async () => ({ deletedCount: 1 }));
  const patientDelete = t.mock.method(Customer, "deleteOne", async filter => { assert.equal(filter.deletionPending, true); return { deletedCount: 1 }; });
  const jobDelete = t.mock.method(PatientDeletionJob, "deleteOne", async () => ({ deletedCount: 1 }));
  await processPendingPatientDeletions();
  assert.deepEqual(deleted, ["drive-one", "drive-two"]);
  assert.equal(metadataDelete.mock.callCount(), 1); assert.equal(patientDelete.mock.callCount(), 1); assert.equal(jobDelete.mock.callCount(), 1);
});

test("Drive deletion failures keep retryable IDs and metadata", async t => {
  const job = { _id: new mongoose.Types.ObjectId(), patientId, status: "pending", driveFileIds: ["drive-one", "drive-two"], attemptCount: 0 };
  t.mock.method(PatientDeletionJob, "find", () => ({ sort() { return this; }, limit: async () => [job] }));
  t.mock.method(PatientDeletionJob, "updateOne", async (filter, update) => {
    if (update.$pull?.driveFileIds) job.driveFileIds = job.driveFileIds.filter(id => id !== update.$pull.driveFileIds);
    if (update.$set?.attemptCount) job.attemptCount = update.$set.attemptCount;
    return { modifiedCount: 1 };
  });
  t.mock.method(PatientDocument, "find", () => ({ select() { return this; }, limit: async () => [] }));
  let first = true; t.mock.method(storage, "deletePrivateDocument", async file => { if (file.driveFileId === "drive-two" && first) { first = false; throw new Error("transient"); } });
  const removePatient = t.mock.method(Customer, "deleteOne", async () => ({ deletedCount: 1 }));
  t.mock.method(PatientDocument, "deleteMany", async () => ({ deletedCount: 1 }));
  t.mock.method(PatientDeletionJob, "deleteOne", async () => ({ deletedCount: 1 }));
  await processPendingPatientDeletions();
  assert.deepEqual(job.driveFileIds, ["drive-two"]); assert.equal(removePatient.mock.callCount(), 0);
});

test("stale deleting rows retry Drive deletion without exposing them", async t => {
  const row = { _id: new mongoose.Types.ObjectId(), driveFileId: "drive-stale" };
  t.mock.method(PatientDocument, "find", () => ({ select() { return this; }, limit: async () => [row] }));
  const deleted = t.mock.method(storage, "deletePrivateDocument", async file => assert.equal(file.driveFileId, "drive-stale"));
  const remove = t.mock.method(PatientDocument, "deleteOne", async filter => { assert.equal(filter.status, "deleting"); return { deletedCount: 1 }; });
  await cleanDeletingDocuments();
  assert.equal(deleted.mock.callCount(), 1); assert.equal(remove.mock.callCount(), 1);
});

test("mixed-provider deletion removes S3 and Drive objects before patient metadata", async t => {
  const job = { _id: new mongoose.Types.ObjectId(), patientId, status: "pending", driveFileIds: ["drive-mixed"], storageKeys: ["legacy/mixed.pdf"], attemptCount: 0 };
  t.mock.method(PatientDeletionJob, "find", () => ({ sort() { return this; }, limit: async () => [job] }));
  t.mock.method(PatientDeletionJob, "updateOne", async (filter, update) => {
    if (update.$pull?.driveFileIds) job.driveFileIds = [];
    if (update.$pull?.storageKeys) job.storageKeys = [];
    return { modifiedCount: 1 };
  });
  t.mock.method(PatientDocument, "find", () => ({ select() { return this; }, limit: async () => [] }));
  const deleted = [];
  t.mock.method(storage, "deletePrivateDocument", async file => deleted.push(storage.providerFor(file)));
  const metadataDelete = t.mock.method(PatientDocument, "deleteMany", async () => ({ deletedCount: 1 }));
  t.mock.method(Customer, "deleteOne", async () => ({ deletedCount: 1 }));
  t.mock.method(PatientDeletionJob, "deleteOne", async () => ({ deletedCount: 1 }));
  await processPendingPatientDeletions();
  assert.deepEqual(deleted.sort(), ["google-drive", "s3"]);
  assert.equal(metadataDelete.mock.callCount(), 1);
});
