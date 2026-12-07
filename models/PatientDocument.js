const mongoose = require("mongoose");

const MAX_PATIENT_DOCUMENT_BYTES = 15 * 1024 * 1024;

const patientDocumentSchema = new mongoose.Schema({
  patientId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Customer",
    required: true,
  },
  originalFilename: { type: String, required: true, maxlength: 255 },
  storageKey: { type: String, required: true, select: false },
  mimeType: { type: String, required: true, enum: ["application/pdf"] },
  fileSize: { type: Number, required: true, min: 1, max: MAX_PATIENT_DOCUMENT_BYTES },
  uploadedAt: { type: Date, required: true, default: Date.now },
  uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
  status: { type: String, enum: ["uploading", "active", "deleting"], default: "active" },
  uploadStartedAt: { type: Date, select: false },
}, { timestamps: false });

patientDocumentSchema.index({ patientId: 1, status: 1, uploadedAt: -1 });

module.exports = mongoose.model("PatientDocument", patientDocumentSchema);
module.exports.MAX_PATIENT_DOCUMENT_BYTES = MAX_PATIENT_DOCUMENT_BYTES;
