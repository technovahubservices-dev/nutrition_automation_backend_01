const assert = require("node:assert/strict");
const { test } = require("node:test");
const storage = require("../services/patientDocumentStorage");

test("provider selection is based on trusted persisted metadata", () => {
  assert.equal(storage.providerFor({ storageProvider: "s3", storageKey: "legacy/key" }), "s3");
  assert.equal(storage.providerFor({ storageProvider: "google-drive", driveFileId: "drive-id" }), "google-drive");
  assert.equal(storage.providerFor({ storageKey: "legacy/key" }), "s3");
  assert.throws(() => storage.providerFor({}), storage.StorageConfigurationError);
});

test("missing legacy S3 configuration fails without changing metadata", async () => {
  const previousBucket = process.env.PATIENT_DOCUMENTS_S3_BUCKET;
  const previousRegion = process.env.AWS_REGION;
  delete process.env.PATIENT_DOCUMENTS_S3_BUCKET;
  delete process.env.AWS_REGION;
  await assert.rejects(storage.getPrivateDocument({ storageProvider: "s3", storageKey: "legacy/key" }), storage.StorageConfigurationError);
  if (previousBucket === undefined) delete process.env.PATIENT_DOCUMENTS_S3_BUCKET; else process.env.PATIENT_DOCUMENTS_S3_BUCKET = previousBucket;
  if (previousRegion === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = previousRegion;
});
