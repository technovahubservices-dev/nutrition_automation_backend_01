const mongoose = require("mongoose");

const patientDeletionJobSchema = new mongoose.Schema({
  patientId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Customer",
    required: true,
    unique: true,
  },
  driveFileIds: { type: [String], default: [] },
  storageKeys: { type: [String], default: [] },
  status: { type: String, enum: ["prepared", "pending"], required: true, default: "prepared" },
  attemptCount: { type: Number, required: true, default: 0 },
  nextAttemptAt: { type: Date, required: true, default: Date.now },
  lastError: { type: String, maxlength: 200, select: false },
}, { timestamps: true });

patientDeletionJobSchema.index({ status: 1, nextAttemptAt: 1 });

module.exports = mongoose.model("PatientDeletionJob", patientDeletionJobSchema);
