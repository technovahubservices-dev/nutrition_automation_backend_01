const mongoose = require("mongoose");

// There is one central business Drive connection. The refresh token is encrypted
// before it is persisted and is never selected or serialized by default.
const googleDriveConnectionSchema = new mongoose.Schema({
  provider: { type: String, enum: ["google-drive"], unique: true, default: "google-drive" },
  encryptedRefreshToken: { type: String, required: true, select: false },
  accountEmail: { type: String, default: null, maxlength: 320 },
  scopes: { type: [String], default: [] },
  authorizationStatus: { type: String, enum: ["connected", "reauthorization-required"], default: "connected" },
  connectedAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
}, { timestamps: false });

googleDriveConnectionSchema.pre("save", function updateTimestamp() {
  this.updatedAt = new Date();
});

module.exports = mongoose.model("GoogleDriveConnection", googleDriveConnectionSchema);
