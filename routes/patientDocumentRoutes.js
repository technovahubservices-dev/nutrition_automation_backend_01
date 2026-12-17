const crypto = require("node:crypto");
const path = require("node:path");
const express = require("express");
const multer = require("multer");
const mongoose = require("mongoose");

const Customer = require("../models/Customer");
const PatientDocument = require("../models/PatientDocument");
const { MAX_PATIENT_DOCUMENT_BYTES } = require("../models/PatientDocument");
const authMiddleware = require("../middleware/authMiddleware");
const requireActiveAdmin = require("../middleware/requireActiveAdmin");
const storage = require("../services/patientDocumentStorage");

const router = express.Router({ mergeParams: true });
router.use(authMiddleware, requireActiveAdmin);

const PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = new Map([
  ["image/jpeg", [".jpg", ".jpeg"]],
  ["image/png", [".png"]],
  ["image/webp", [".webp"]],
]);
const DOCUMENT_TYPES = new Map([["application/pdf", [".pdf"]], ...IMAGE_TYPES]);

function validId(value) { return mongoose.isObjectIdOrHexString(value); }

const SAFE_OPERATIONS = new Set([
  "Customer.findById",
  "Customer.findOneAndUpdate",
  "Customer.updateOne",
  "Multer.parse",
  "PatientDocument.create",
  "PatientDocument.updateOne",
  "PatientDocument.find",
  "PatientDocument.deleteOne",
  "storage.putPrivateDocument",
  "storage.deletePrivateDocument",
  "find-folder",
  "create-folder",
  "upload-file",
  "refresh-access-token",
  "exchange-code",
  "decrypt-refresh-token",
  "token-request",
  "remote-file-cleanup",
  "temporary-metadata-cleanup",
  "lease-release",
]);

const SAFE_NETWORK_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"]);
const SAFE_AUTH_CODES = new Set(["GOOGLE_TOKEN_HTTP_ERROR", "GOOGLE_TOKEN_RESPONSE_INVALID"]);
const SAFE_UPLOAD_CODES = new Set(["REMOTE_FILE_ID_MISSING", "METADATA_ACTIVATION_FAILED"]);

function safeErrorClass(error) {
  const value = error?.name || error?.constructor?.name || "Error";
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(value) ? value : "Error";
}

function safeErrorCode(error) {
  if (error instanceof storage.GoogleDriveConfigurationError) return "GOOGLE_DRIVE_CONFIGURATION";
  if (error instanceof storage.GoogleDriveAuthorizationError) return SAFE_AUTH_CODES.has(error.code) ? error.code : "GOOGLE_DRIVE_AUTHORIZATION";
  if (error instanceof storage.StorageConfigurationError) return "STORAGE_CONFIGURATION";
  if (error?.code === "GOOGLE_DRIVE_HTTP_ERROR" || error?.code === "GOOGLE_DRIVE_NETWORK_ERROR") return error.code;
  if (error?.code === "LIMIT_FILE_SIZE") return "UPLOAD_LIMIT_FILE_SIZE";
  if (SAFE_UPLOAD_CODES.has(error?.code)) return error.code;
  if (SAFE_NETWORK_CODES.has(error?.code)) return `NETWORK_${error.code}`;
  if (error?.name === "ValidationError") return "DATABASE_VALIDATION";
  if (error?.name === "CastError") return "DATABASE_CAST";
  if (error?.name === "MongoServerError") return "DATABASE_SERVER";
  return "UNCLASSIFIED";
}

function safeErrorMessage(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  if (message === "next is not a function") return message;
  if (message === "Remote file identifier was not returned.") return "Remote file identifier was not returned.";
  if (message === "File metadata could not be activated.") return "File metadata could not be activated.";
  if (error?.name === "ValidationError") return "Schema validation failed.";
  if (error?.name === "CastError") return "Schema cast failed.";
  if (error instanceof storage.GoogleDriveConfigurationError) return "Google Drive configuration failed.";
  if (error instanceof storage.GoogleDriveAuthorizationError) return "Google Drive authorization failed.";
  if (error instanceof storage.StorageConfigurationError) return "Storage configuration failed.";
  if (error?.code === "GOOGLE_DRIVE_HTTP_ERROR") return "Google Drive request failed.";
  if (error?.code === "GOOGLE_DRIVE_NETWORK_ERROR") return "Google Drive network request failed.";
  return "Internal operation failed.";
}

function safeStackLocation(error) {
  const stack = typeof error?.stack === "string" ? error.stack : "";
  const match = stack.match(/(?:^|\n)\s*at\s+(?:[^()\r\n]*\()?[^()\r\n]*[\\/]?([A-Za-z0-9_.-]+\.js):(\d+):(\d+)/);
  if (!match) return undefined;
  return `${match[1]}:${match[2]}:${match[3]}`;
}

function safeOperation(error, fallback) {
  return SAFE_OPERATIONS.has(error?.operation) ? error.operation : fallback;
}

function safeUpstreamStatus(error) {
  const status = Number(error?.status ?? error?.statusCode);
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
}

function logUploadFailure({ stage, operation, error, httpStatus }) {
  const upstreamStatus = safeUpstreamStatus(error);
  const details = {
    event: "patient_file_upload_failure",
    stage,
    operation: safeOperation(error, operation),
    errorClass: safeErrorClass(error),
    errorCode: safeErrorCode(error),
    errorMessage: safeErrorMessage(error),
    httpStatus,
  };
  if (upstreamStatus !== undefined) details.upstreamStatus = upstreamStatus;
  const stackLocation = safeStackLocation(error);
  if (stackLocation) details.stackLocation = stackLocation;
  console.error("[Patient file upload]", JSON.stringify(details));
}

function safeOriginalFilename(value, fallback = "patient-file") {
  const filename = path.basename(String(value || "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255);
  return filename || fallback;
}

function metadata(file) {
  return {
    _id: file._id, patientId: file.patientId, category: file.category,
    originalFilename: file.originalFilename, storageProvider: file.storageProvider,
    mimeType: file.mimeType, fileSize: file.fileSize, uploadedAt: file.uploadedAt,
    uploadedBy: file.uploadedBy || null,
  };
}

function signatureMatches(file) {
  const bytes = file.buffer;
  if (file.mimetype === "application/pdf") return bytes.length >= 5 && bytes.subarray(0, 5).toString("ascii") === "%PDF-";
  if (file.mimetype === "image/jpeg") return bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  if (file.mimetype === "image/png") return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (file.mimetype === "image/webp") return bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
  return false;
}

async function cleanupPreviousProfilePhotos(patientId, documentId) {
  let previousPhotos;
  try {
    previousPhotos = await PatientDocument.find({ patientId, category: "profile-photo", status: "active", _id: { $ne: documentId } }).select("+driveFileId +storageKey").lean();
  } catch (error) {
    logUploadFailure({ stage: "previous-photo-query", operation: "PatientDocument.find", error, httpStatus: 201 });
    return;
  }

  for (const previous of previousPhotos) {
    try {
      await PatientDocument.updateOne({ _id: previous._id, status: "active" }, { $set: { status: "deleting" } });
    } catch (error) {
      logUploadFailure({ stage: "previous-photo-mark-deleting", operation: "PatientDocument.updateOne", error, httpStatus: 201 });
      continue;
    }

    try {
      await storage.deletePrivateDocument(previous);
    } catch (error) {
      logUploadFailure({ stage: "previous-photo-drive-delete", operation: "storage.deletePrivateDocument", error, httpStatus: 201 });
      continue;
    }

    try {
      await PatientDocument.deleteOne({ _id: previous._id, status: "deleting" });
    } catch (error) {
      logUploadFailure({ stage: "previous-photo-metadata-delete", operation: "PatientDocument.deleteOne", error, httpStatus: 201 });
    }
  }
}

function uploadMiddleware(allowedTypes, maxBytes) {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxBytes, files: 1, fields: 0, parts: 1 },
    fileFilter: (req, file, callback) => {
      const extension = path.extname(file.originalname || "").toLowerCase();
      const extensions = allowedTypes.get(file.mimetype);
      callback(null, Boolean(extensions?.includes(extension)));
    },
  }).single("file");
}

function findPatient(patientId) {
  return Customer.findById(patientId).select("_id +deletionPending").then(patient => patient && !patient.deletionPending ? patient : null);
}

async function acquireUploadLease(patientId, token) {
  const now = new Date();
  const patient = await Customer.findOneAndUpdate({ _id: patientId, deletionPending: { $ne: true }, $or: [
    { documentOperationExpiresAt: { $exists: false } }, { documentOperationExpiresAt: { $lte: now } },
  ] }, { $set: { documentOperationToken: token, documentOperationExpiresAt: new Date(now.getTime() + 2 * 60 * 60 * 1000) } }, { new: true }).select("_id");
  return Boolean(patient);
}

async function releaseUploadLease(patientId, token) {
  await Customer.updateOne({ _id: patientId, documentOperationToken: token }, { $unset: { documentOperationToken: "", documentOperationExpiresAt: "" } });
}

async function uploadFile(req, res, category, allowedTypes, maxBytes) {
  const { patientId } = req.params;
  if (!validId(patientId)) return res.status(400).json({ message: "Invalid patient ID." });
  try {
    if (!await findPatient(patientId)) return res.status(404).json({ message: "Patient not found." });
  } catch (error) {
    logUploadFailure({ stage: "patient-lookup", operation: "Customer.findById", error, httpStatus: 500 });
    return res.status(500).json({ message: "Could not verify the patient." });
  }
  if (!req.is("multipart/form-data")) return res.status(415).json({ message: "Upload one file using multipart/form-data." });

  try {
    await new Promise((resolve, reject) => uploadMiddleware(allowedTypes, maxBytes)(req, res, error => error ? reject(error) : resolve()));
  } catch (error) {
    const httpStatus = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    logUploadFailure({ stage: "upload-middleware", operation: "Multer.parse", error, httpStatus });
    if (error.code === "LIMIT_FILE_SIZE") return res.status(httpStatus).json({ message: `Files must be ${Math.floor(maxBytes / (1024 * 1024))} MiB or less.` });
    return res.status(400).json({ message: "Invalid file upload." });
  }
  if (!req.file) return res.status(415).json({ message: "Select a supported file." });
  if (!signatureMatches(req.file)) return res.status(415).json({ message: "The uploaded file signature is invalid." });

  const operationToken = crypto.randomUUID();
  const driveFileId = `pending-${crypto.randomUUID()}`;
  const documentId = new mongoose.Types.ObjectId();
  let leased = false;
  let metadataCreated = false;
  let remoteFile;
  let metadataActivated = false;
  let stage = "lease-acquire";
  let operation = "Customer.findOneAndUpdate";
  try {
    stage = "lease-acquire";
    operation = "Customer.findOneAndUpdate";
    leased = await acquireUploadLease(patientId, operationToken);
    if (!leased) return res.status(409).json({ message: "Patient files are being changed or deleted. Try again shortly." });

    stage = "metadata-create";
    operation = "PatientDocument.create";
    await PatientDocument.create({ _id: documentId, patientId, category, originalFilename: safeOriginalFilename(req.file.originalname, category === "profile-photo" ? "profile-photo" : "patient-file"), storageProvider: "google-drive", driveFileId, mimeType: req.file.mimetype, fileSize: req.file.size, uploadedAt: new Date(), uploadedBy: req.admin?.adminId || null, status: "uploading", uploadStartedAt: new Date() });
    metadataCreated = true;

    stage = "storage-upload";
    operation = "storage.putPrivateDocument";
    remoteFile = await storage.putPrivateDocument({ patientId, category, filename: safeOriginalFilename(req.file.originalname), mimeType: req.file.mimetype, body: req.file.buffer });

    if (!remoteFile?.id) {
      const error = new Error("Remote file identifier was not returned.");
      error.code = "REMOTE_FILE_ID_MISSING";
      throw error;
    }

    stage = "metadata-activation";
    operation = "PatientDocument.updateOne";
    const promoted = await PatientDocument.updateOne({ _id: documentId, patientId, status: "uploading" }, { $set: { status: "active", driveFileId: remoteFile.id }, $unset: { uploadStartedAt: "" } });
    if (promoted.matchedCount !== 1) {
      const error = new Error("File metadata could not be activated.");
      error.code = "METADATA_ACTIVATION_FAILED";
      throw error;
    }
    metadataActivated = true;

    if (category === "profile-photo") {
      await cleanupPreviousProfilePhotos(patientId, documentId);
    }
    const file = { _id: documentId, patientId, category, originalFilename: safeOriginalFilename(req.file.originalname), storageProvider: "google-drive", driveFileId: remoteFile.id, mimeType: req.file.mimetype, fileSize: req.file.size, uploadedAt: new Date(), uploadedBy: req.admin?.adminId || null };
    return res.status(201).json({ file: metadata(file), ...(category === "document" ? { document: metadata(file) } : { photo: metadata(file) }) });
  } catch (error) {
    const httpStatus = error instanceof storage.GoogleDriveConfigurationError || error instanceof storage.GoogleDriveAuthorizationError ? 503 : 502;
    logUploadFailure({ stage, operation, error, httpStatus });

    if (remoteFile?.id && !metadataActivated) {
      try {
        await storage.deletePrivateDocument({ storageProvider: "google-drive", driveFileId: remoteFile.id });
      } catch (cleanupError) {
        logUploadFailure({ stage: "failed-upload-drive-cleanup", operation: "remote-file-cleanup", error: cleanupError, httpStatus });
      }
    }
    if (metadataCreated && !metadataActivated) {
      try {
        await PatientDocument.deleteOne({ _id: documentId, patientId, status: "uploading" });
      } catch (cleanupError) {
        logUploadFailure({ stage: "failed-upload-metadata-cleanup", operation: "temporary-metadata-cleanup", error: cleanupError, httpStatus });
      }
    }
    if (error instanceof storage.GoogleDriveConfigurationError) return res.status(httpStatus).json({ message: "Google Drive is not connected. An administrator must authorize secure file storage." });
    if (error instanceof storage.GoogleDriveAuthorizationError) return res.status(httpStatus).json({ message: "Google Drive authorization has expired or was revoked." });
    return res.status(httpStatus).json({ message: "Could not securely store the file." });
  } finally {
    if (leased) {
      try {
        await releaseUploadLease(patientId, operationToken);
      } catch (error) {
        logUploadFailure({ stage: "lease-release", operation: "lease-release", error, httpStatus: metadataActivated ? 201 : 502 });
      }
    }
  }
}

router.get("/", async (req, res) => {
  const { patientId } = req.params;
  if (!validId(patientId)) return res.status(400).json({ message: "Invalid patient ID." });
  try {
    if (!await findPatient(patientId)) return res.status(404).json({ message: "Patient not found." });
    const files = await PatientDocument.find({ patientId, category: "document", status: "active" }).sort({ uploadedAt: -1 }).lean();
    return res.json({ documents: files.map(metadata), files: files.map(metadata) });
  } catch { return res.status(500).json({ message: "Could not load patient documents." }); }
});

router.post("/", (req, res) => uploadFile(req, res, "document", DOCUMENT_TYPES, MAX_PATIENT_DOCUMENT_BYTES));

async function streamFile(req, res, disposition) {
  const { patientId, documentId } = req.params;
  if (!validId(patientId) || !validId(documentId)) return res.status(400).json({ message: "Invalid file request." });
  try {
    if (!await findPatient(patientId)) return res.status(404).json({ message: "Patient not found." });
    const file = await PatientDocument.findOne({ _id: documentId, patientId, category: "document", status: "active" }).select("+driveFileId +storageKey");
    if (!file) return res.status(404).json({ message: "Document not found." });
    const contents = await storage.getPrivateDocument(file);
    const asciiName = file.originalFilename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const encodedName = encodeURIComponent(file.originalFilename);
    res.set({ "Content-Type": file.mimeType, "Content-Length": String(file.fileSize), "Content-Disposition": `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    if (contents.body && typeof contents.body.pipe === "function") return contents.body.pipe(res);
    return res.status(200).send(contents.body);
  } catch (error) {
    if (error instanceof storage.StorageConfigurationError || error instanceof storage.GoogleDriveConfigurationError || error instanceof storage.GoogleDriveAuthorizationError) return res.status(503).json({ message: "Private document storage is not configured or connected." });
    return res.status(502).json({ message: "Could not retrieve the patient file." });
  }
}

router.get("/:documentId/content", (req, res) => streamFile(req, res, "inline"));
router.get("/:documentId/download", (req, res) => streamFile(req, res, "attachment"));

router.delete("/:documentId", async (req, res) => {
  const { patientId, documentId } = req.params;
  if (!validId(patientId) || !validId(documentId)) return res.status(400).json({ message: "Invalid file request." });
  try {
    if (!await findPatient(patientId)) return res.status(404).json({ message: "Patient not found." });
    const file = await PatientDocument.findOneAndUpdate({ _id: documentId, patientId, category: "document", status: "active" }, { $set: { status: "deleting" } }, { new: true }).select("+driveFileId +storageKey");
    if (!file) return res.status(404).json({ message: "Document not found." });
    try { await storage.deletePrivateDocument(file); } catch (error) {
      await PatientDocument.updateOne({ _id: documentId, patientId, status: "deleting" }, { $set: { status: "active" } }).catch(() => {});
      if (error instanceof storage.StorageConfigurationError || error instanceof storage.GoogleDriveConfigurationError || error instanceof storage.GoogleDriveAuthorizationError) return res.status(503).json({ message: "Private document storage is not configured or connected." });
      return res.status(502).json({ message: "Could not delete the stored file." });
    }
    await PatientDocument.deleteOne({ _id: documentId, patientId, status: "deleting" });
    return res.status(204).end();
  } catch { return res.status(500).json({ message: "Could not delete the patient document." }); }
});

module.exports = router;
module.exports.uploadFile = uploadFile;
module.exports.PHOTO_MAX_BYTES = PHOTO_MAX_BYTES;
module.exports.IMAGE_TYPES = IMAGE_TYPES;
