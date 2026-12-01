const mongoose = require("mongoose");
const Admin = require("../models/Admin");

async function requireActiveAdmin(req, res, next) {
  const { adminId, role } = req.admin || {};
  if (role !== "admin" || !mongoose.isObjectIdOrHexString(adminId)) {
    return res.status(403).json({ message: "Active administrator access is required." });
  }

  try {
    const admin = await Admin.exists({ _id: adminId, role: "admin", active: true });
    if (!admin) {
      return res.status(403).json({ message: "Active administrator access is required." });
    }
    return next();
  } catch {
    return res.status(503).json({ message: "Administrator access could not be verified." });
  }
}

module.exports = requireActiveAdmin;
