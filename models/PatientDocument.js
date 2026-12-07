const mongoose = require("mongoose");

const MAX_PATIENT_DOCUMENT_BYTES = 15 * 1024 * 1024;

const patientDocumentSchema = new mongoose.Schema({
  patientId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Customer",
    required: true,
  },
  category: { type: String, enum: ["document", "profile-photo", "other"], default: "document", index: true },
  originalFilename: { type: String, required: true, maxlength: 255 },
  // New records explicitly use Google Drive. Legacy records may omit this field
  // and are treated as S3 records when they contain storageKey.
  storageProvider: { type: String, enum: ["google-drive", "s3", "legacy-s3"], required: false },
  storageKey: { type: String, select: false },
  driveFileId: { type: String, select: false },
  mimeType: { type: String, required: true, maxlength: 100 },
  fileSize: { type: Number, required: true, min: 1, max: MAX_PATIENT_DOCUMENT_BYTES },
  uploadedAt: { type: Date, required: true, default: Date.now },
  uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
  status: { type: String, enum: ["uploading", "active", "deleting"], default: "active" },
  uploadStartedAt: { type: Date, select: false },
}, { timestamps: false });

patientDocumentSchema.index({ patientId: 1, category: 1, status: 1, uploadedAt: -1 });

patientDocumentSchema.pre("validate", function validateProvider(next) {
  const provider = this.storageProvider || (this.storageKey ? "s3" : null);
  if (provider === "google-drive" && !this.driveFileId) return next(new Error("Google Drive documents require a driveFileId."));
  if ((provider === "s3" || provider === "legacy-s3") && !this.storageKey) return next(new Error("S3 documents require a storageKey."));
  if (!provider) return next(new Error("Patient documents require a storage provider."));
  return next();
});

module.exports = mongoose.model("PatientDocument", patientDocumentSchema);
module.exports.MAX_PATIENT_DOCUMENT_BYTES = MAX_PATIENT_DOCUMENT_BYTES;
