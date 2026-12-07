const crypto = require("node:crypto");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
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

const receiveUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PATIENT_DOCUMENT_BYTES, files: 1, fields: 0, parts: 1 },
  fileFilter: (req, file, callback) => {
    const extension = path.extname(file.originalname || "").toLowerCase();
    if (file.mimetype !== "application/pdf" || extension !== ".pdf") {
      return callback(null, false);
    }
    return callback(null, true);
  },
}).single("file");

function validId(value) {
  return mongoose.isObjectIdOrHexString(value);
}

function metadata(document) {
  return {
    _id: document._id,
    patientId: document.patientId,
    originalFilename: document.originalFilename,
    mimeType: document.mimeType,
    fileSize: document.fileSize,
    uploadedAt: document.uploadedAt,
    uploadedBy: document.uploadedBy || null,
  };
}

function safeOriginalFilename(value) {
  const filename = path.basename(String(value || "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 255);
  return filename || "document.pdf";
}

async function findPatient(patientId) {
  const patient = await Customer.findById(patientId).select("_id +deletionPending");
  return patient && !patient.deletionPending ? patient : null;
}

async function acquireUploadLease(patientId, token) {
  const now = new Date();
  const patient = await Customer.findOneAndUpdate(
    {
      _id: patientId,
      deletionPending: { $ne: true },
      $or: [
        { documentOperationExpiresAt: { $exists: false } },
        { documentOperationExpiresAt: { $lte: now } },
      ],
    },
    { $set: { documentOperationToken: token, documentOperationExpiresAt: new Date(now.getTime() + 2 * 60 * 60 * 1000) } },
    { new: true },
  ).select("_id");
  return Boolean(patient);
}

async function releaseUploadLease(patientId, token) {
  await Customer.updateOne(
    { _id: patientId, documentOperationToken: token },
    { $unset: { documentOperationToken: "", documentOperationExpiresAt: "" } },
  );
}

router.get("/", async (req, res) => {
  const { patientId } = req.params;
  if (!validId(patientId)) return res.status(400).json({ message: "Invalid patient ID." });

  try {
    if (!await findPatient(patientId)) return res.status(404).json({ message: "Patient not found." });
    const documents = await PatientDocument.find({ patientId, status: "active" })
      .sort({ uploadedAt: -1 })
      .lean();
    return res.json({ documents: documents.map(metadata) });
  } catch {
    return res.status(500).json({ message: "Could not load patient documents." });
  }
});

router.post("/", async (req, res) => {
  const { patientId } = req.params;
  if (!validId(patientId)) return res.status(400).json({ message: "Invalid patient ID." });

  try {
    if (!await findPatient(patientId)) return res.status(404).json({ message: "Patient not found." });
  } catch {
    return res.status(500).json({ message: "Could not verify the patient." });
  }

  if (!req.is("multipart/form-data")) {
    return res.status(415).json({ message: "Upload one PDF using multipart/form-data." });
  }

  try {
    await new Promise((resolve, reject) => {
      receiveUpload(req, res, error => error ? reject(error) : resolve());
    });
  } catch (error) {
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ message: "PDF files must be 15 MiB or less." });
    }
    return res.status(400).json({ message: "Invalid document upload." });
  }

  if (!req.file) return res.status(415).json({ message: "Select a PDF file." });
  if (req.file.buffer.length < 5 || req.file.buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
    return res.status(415).json({ message: "The uploaded file is not a valid PDF." });
  }

  const storageKey = `patient-documents/${patientId}/${crypto.randomUUID()}.pdf`;
  const documentId = new mongoose.Types.ObjectId();
  const operationToken = randomUUID();
  let leased = false;
  let metadataCreated = false;
  let putAttempted = false;
  try {
    leased = await acquireUploadLease(patientId, operationToken);
    if (!leased) return res.status(409).json({ message: "Patient documents are being changed or deleted. Try again shortly." });

    await PatientDocument.create({
      _id: documentId,
      patientId,
      originalFilename: safeOriginalFilename(req.file.originalname),
      storageKey,
      mimeType: "application/pdf",
      fileSize: req.file.size,
      uploadedAt: new Date(),
      uploadedBy: req.admin?.adminId || null,
      status: "uploading",
      uploadStartedAt: new Date(),
    });
    metadataCreated = true;

    putAttempted = true;
    await storage.putPrivateDocument({ key: storageKey, body: req.file.buffer, mimeType: "application/pdf" });
    const promoted = await PatientDocument.updateOne(
      { _id: documentId, patientId, status: "uploading" },
      { $set: { status: "active" }, $unset: { uploadStartedAt: "" } },
    );
    if (promoted.matchedCount !== 1) throw new Error("Document metadata could not be activated.");

    const document = {
      _id: documentId,
      patientId,
      originalFilename: safeOriginalFilename(req.file.originalname),
      mimeType: "application/pdf",
      fileSize: req.file.size,
      uploadedAt: new Date(),
      uploadedBy: req.admin?.adminId || null,
    };
    return res.status(201).json({ document: metadata(document) });
  } catch (error) {
    let objectRemoved = !putAttempted;
    if (putAttempted) {
      try {
        await storage.deletePrivateDocument(storageKey);
        objectRemoved = true;
      } catch {
        objectRemoved = false;
      }
    }
    if (metadataCreated && objectRemoved) {
      await PatientDocument.deleteOne({ _id: documentId, patientId, status: "uploading" }).catch(() => {});
    }
    if (error instanceof storage.StorageConfigurationError) {
      return res.status(503).json({ message: "Secure document storage is not configured." });
    }
    return res.status(502).json({ message: "Could not securely store the PDF." });
  } finally {
    if (leased) await releaseUploadLease(patientId, operationToken).catch(() => {});
  }
});

router.get("/:documentId/content", async (req, res) => {
  const { patientId, documentId } = req.params;
  if (!validId(patientId) || !validId(documentId)) return res.status(400).json({ message: "Invalid document request." });

  try {
    if (!await findPatient(patientId)) return res.status(404).json({ message: "Patient not found." });
    const document = await PatientDocument.findOne({ _id: documentId, patientId, status: "active" })
      .select("+storageKey");
    if (!document) return res.status(404).json({ message: "Document not found." });

    const contents = await storage.getPrivateDocument(document.storageKey);
    const asciiName = document.originalFilename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const encodedName = encodeURIComponent(document.originalFilename).replace(/['()]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Length": String(contents.length),
      "Content-Disposition": `inline; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
    return res.status(200).send(contents);
  } catch (error) {
    if (error instanceof storage.StorageConfigurationError) {
      return res.status(503).json({ message: "Secure document storage is not configured." });
    }
    return res.status(502).json({ message: "Could not retrieve the PDF." });
  }
});

router.delete("/:documentId", async (req, res) => {
  const { patientId, documentId } = req.params;
  if (!validId(patientId) || !validId(documentId)) return res.status(400).json({ message: "Invalid document request." });

  try {
    if (!await findPatient(patientId)) return res.status(404).json({ message: "Patient not found." });
    let document = await PatientDocument.findOneAndUpdate(
      { _id: documentId, patientId, status: "active" },
      { $set: { status: "deleting" } },
      { new: true },
    ).select("+storageKey");

    // Retrying a partially completed deletion is safe because object deletion is idempotent.
    if (!document) {
      document = await PatientDocument.findOne({ _id: documentId, patientId, status: "deleting" })
        .select("+storageKey");
    }
    if (!document) return res.status(404).json({ message: "Document not found." });

    try {
      await storage.deletePrivateDocument(document.storageKey);
    } catch (error) {
      await PatientDocument.updateOne(
        { _id: documentId, patientId, status: "deleting" },
        { $set: { status: "active" } },
      ).catch(() => {});
      if (error instanceof storage.StorageConfigurationError) {
        return res.status(503).json({ message: "Secure document storage is not configured." });
      }
      return res.status(502).json({ message: "Could not delete the stored PDF." });
    }

    await PatientDocument.deleteOne({ _id: documentId, patientId, status: "deleting" });
    return res.status(204).end();
  } catch {
    return res.status(500).json({ message: "Could not delete the patient document." });
  }
});

module.exports = router;
