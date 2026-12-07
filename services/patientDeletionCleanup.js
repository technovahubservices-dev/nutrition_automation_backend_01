const Customer = require("../models/Customer");
const PatientDocument = require("../models/PatientDocument");
const PatientDeletionJob = require("../models/PatientDeletionJob");
const storage = require("./patientDocumentStorage");

let cleanupRunning = false;
const BATCH_SIZE = 10;
const BASE_RETRY_MS = 30_000;
const MAX_RETRY_MS = 60 * 60_000;
const STALE_UPLOAD_MS = 3 * 60 * 60_000;

function nextRetryAt(attemptCount, now = Date.now()) {
  const exponent = Math.min(Math.max(attemptCount - 1, 0), 12);
  return new Date(now + Math.min(BASE_RETRY_MS * (2 ** exponent), MAX_RETRY_MS));
}

async function retryLater(job, error) {
  const attemptCount = (job.attemptCount || 0) + 1;
  await PatientDeletionJob.updateOne(
    { _id: job._id },
    {
      $set: {
        attemptCount,
        nextAttemptAt: nextRetryAt(attemptCount),
        lastError: error?.name === "StorageConfigurationError"
          ? "Private object storage is not configured."
          : "Patient document cleanup failed.",
      },
    },
  );
}

async function processJob(job) {
  if (job.status === "prepared") {
    const patient = await Customer.findById(job.patientId).select("+deletionPending");
    if (patient && !patient.deletionPending) {
      await PatientDeletionJob.deleteOne({ _id: job._id, status: "prepared" });
      return;
    }

    await PatientDocument.updateMany(
      { patientId: job.patientId, status: "active" },
      { $set: { status: "deleting" } },
    );
    await PatientDeletionJob.updateOne(
      { _id: job._id, status: "prepared" },
      { $set: { status: "pending", nextAttemptAt: new Date() } },
    );
  }

  for (const key of job.storageKeys || []) {
    await storage.deletePrivateDocument(key);
    await PatientDeletionJob.updateOne(
      { _id: job._id, storageKeys: key },
      { $pull: { storageKeys: key }, $set: { nextAttemptAt: new Date() } },
    );
  }

  await PatientDocument.deleteMany({ patientId: job.patientId });
  await Customer.deleteOne({ _id: job.patientId, deletionPending: true });
  await PatientDeletionJob.deleteOne({ _id: job._id });
}

async function processPendingPatientDeletions() {
  if (cleanupRunning) return;
  cleanupRunning = true;
  const now = new Date();
  try {
    const jobs = await PatientDeletionJob.find({
      status: { $in: ["prepared", "pending"] },
      nextAttemptAt: { $lte: now },
    }).sort({ nextAttemptAt: 1 }).limit(BATCH_SIZE);

    for (const job of jobs) {
      try {
        await processJob(job);
      } catch (error) {
        try {
          await retryLater(job, error);
        } catch {
          // Keep the durable job unchanged; it remains available for the next scan.
          console.error("[Patient cleanup] Could not record a retry.");
        }
      }
    }

    await cleanDeletingDocuments();
    await cleanStaleUploads(now);
  } catch {
    console.error("[Patient cleanup] Could not load cleanup jobs.");
  } finally {
    cleanupRunning = false;
  }
}

async function cleanDeletingDocuments() {
  const documents = await PatientDocument.find({ status: "deleting" })
    .select("+storageKey")
    .limit(BATCH_SIZE);

  for (const document of documents) {
    try {
      await storage.deletePrivateDocument(document.storageKey);
      await PatientDocument.deleteOne({ _id: document._id, status: "deleting" });
    } catch {
      // Keep the hidden metadata row for the next retry.
    }
  }
}

async function cleanStaleUploads(now = new Date()) {
  const staleBefore = new Date(now.getTime() - STALE_UPLOAD_MS);
  const documents = await PatientDocument.find({
    status: "uploading",
    uploadStartedAt: { $lte: staleBefore },
  }).select("+storageKey").limit(BATCH_SIZE);

  for (const document of documents) {
    try {
      await storage.deletePrivateDocument(document.storageKey);
      await PatientDocument.deleteOne({ _id: document._id, status: "uploading" });
    } catch {
      // The placeholder remains durable and is retried on the next cleanup scan.
    }
  }
}

module.exports = {
  processPendingPatientDeletions,
  nextRetryAt,
  cleanDeletingDocuments,
  cleanStaleUploads,
};
