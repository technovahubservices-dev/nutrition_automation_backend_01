const express = require("express");
const mongoose = require("mongoose");
const Customer = require("../models/Customer");
const PatientDocument = require("../models/PatientDocument");
const authMiddleware = require("../middleware/authMiddleware");
const requireActiveAdmin = require("../middleware/requireActiveAdmin");
const storage = require("../services/patientDocumentStorage");
const { uploadFile, PHOTO_MAX_BYTES, IMAGE_TYPES } = require("./patientDocumentRoutes");

const router = express.Router({ mergeParams: true });
router.use(authMiddleware, requireActiveAdmin);

function validId(value) { return mongoose.isObjectIdOrHexString(value); }

router.post("/", (req, res) => uploadFile(req, res, "profile-photo", IMAGE_TYPES, PHOTO_MAX_BYTES));

router.get("/content", async (req, res) => {
  const { patientId } = req.params;
  if (!validId(patientId)) return res.status(400).json({ message: "Invalid patient ID." });
  try {
    const patient = await Customer.findById(patientId).select("_id +deletionPending");
    if (!patient || patient.deletionPending) return res.status(404).json({ message: "Patient not found." });
    const file = await PatientDocument.findOne({ patientId, category: "profile-photo", status: "active" }).sort({ uploadedAt: -1 }).select("+driveFileId +storageKey");
    if (!file) return res.status(404).json({ message: "Profile photo not found." });
    const contents = await storage.getPrivateDocument(file);
    res.set({ "Content-Type": file.mimeType, "Content-Length": String(file.fileSize), "Content-Disposition": "inline", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    if (contents.body && typeof contents.body.pipe === "function") return contents.body.pipe(res);
    return res.send(contents.body);
  } catch (error) {
    if (error instanceof storage.GoogleDriveConfigurationError || error instanceof storage.GoogleDriveAuthorizationError) return res.status(503).json({ message: "Google Drive is not connected." });
    return res.status(502).json({ message: "Could not retrieve the profile photo." });
  }
});

router.delete("/", async (req, res) => {
  const { patientId } = req.params;
  if (!validId(patientId)) return res.status(400).json({ message: "Invalid patient ID." });
  try {
    const file = await PatientDocument.findOneAndUpdate({ patientId, category: "profile-photo", status: "active" }, { $set: { status: "deleting" } }, { new: true }).select("+driveFileId +storageKey");
    if (!file) return res.status(404).json({ message: "Profile photo not found." });
    try { await storage.deletePrivateDocument(file); } catch (error) {
      await PatientDocument.updateOne({ _id: file._id, status: "deleting" }, { $set: { status: "active" } }).catch(() => {});
      if (error instanceof storage.StorageConfigurationError || error instanceof storage.GoogleDriveConfigurationError || error instanceof storage.GoogleDriveAuthorizationError) return res.status(503).json({ message: "Private file storage is not configured or connected." });
      return res.status(502).json({ message: "Could not delete the profile photo." });
    }
    await PatientDocument.deleteOne({ _id: file._id, status: "deleting" });
    return res.status(204).end();
  } catch { return res.status(500).json({ message: "Could not remove the profile photo." }); }
});

module.exports = router;
