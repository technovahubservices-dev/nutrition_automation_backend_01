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
  } catch { return res.status(500).json({ message: "Could not verify the patient." }); }
  if (!req.is("multipart/form-data")) return res.status(415).json({ message: "Upload one file using multipart/form-data." });

  try {
    await new Promise((resolve, reject) => uploadMiddleware(allowedTypes, maxBytes)(req, res, error => error ? reject(error) : resolve()));
  } catch (error) {
    if (error.code === "LIMIT_FILE_SIZE") return res.status(413).json({ message: `Files must be ${Math.floor(maxBytes / (1024 * 1024))} MiB or less.` });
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
  try {
    leased = await acquireUploadLease(patientId, operationToken);
    if (!leased) return res.status(409).json({ message: "Patient files are being changed or deleted. Try again shortly." });
    await PatientDocument.create({ _id: documentId, patientId, category, originalFilename: safeOriginalFilename(req.file.originalname, category === "profile-photo" ? "profile-photo" : "patient-file"), storageProvider: "google-drive", driveFileId, mimeType: req.file.mimetype, fileSize: req.file.size, uploadedAt: new Date(), uploadedBy: req.admin?.adminId || null, status: "uploading", uploadStartedAt: new Date() });
    metadataCreated = true;
    remoteFile = await storage.putPrivateDocument({ patientId, category, filename: safeOriginalFilename(req.file.originalname), mimeType: req.file.mimetype, body: req.file.buffer });
    const promoted = await PatientDocument.updateOne({ _id: documentId, patientId, status: "uploading" }, { $set: { status: "active", driveFileId: remoteFile.id }, $unset: { uploadStartedAt: "" } });
    if (promoted.matchedCount !== 1) throw new Error("File metadata could not be activated.");
    if (category === "profile-photo") {
      const previousPhotos = await PatientDocument.find({ patientId, category, status: "active", _id: { $ne: documentId } }).select("+driveFileId +storageKey").lean();
      for (const previous of previousPhotos) {
        await PatientDocument.updateOne({ _id: previous._id, status: "active" }, { $set: { status: "deleting" } });
        try {
          await storage.deletePrivateDocument(previous);
          await PatientDocument.deleteOne({ _id: previous._id, status: "deleting" });
        } catch {
          // Keep the old row hidden and retryable through the cleanup worker.
        }
      }
    }
    const file = { _id: documentId, patientId, category, originalFilename: safeOriginalFilename(req.file.originalname), storageProvider: "google-drive", driveFileId: remoteFile.id, mimeType: req.file.mimetype, fileSize: req.file.size, uploadedAt: new Date(), uploadedBy: req.admin?.adminId || null };
    return res.status(201).json({ file: metadata(file), ...(category === "document" ? { document: metadata(file) } : { photo: metadata(file) }) });
  } catch (error) {
    if (remoteFile?.id) await storage.deletePrivateDocument({ storageProvider: "google-drive", driveFileId: remoteFile.id }).catch(() => {});
    if (metadataCreated) await PatientDocument.deleteOne({ _id: documentId, patientId, status: "uploading" }).catch(() => {});
    if (error instanceof storage.GoogleDriveConfigurationError) return res.status(503).json({ message: "Google Drive is not connected. An administrator must authorize secure file storage." });
    if (error instanceof storage.GoogleDriveAuthorizationError) return res.status(503).json({ message: "Google Drive authorization has expired or was revoked." });
    return res.status(502).json({ message: "Could not securely store the file." });
  } finally { if (leased) await releaseUploadLease(patientId, operationToken).catch(() => {}); }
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
