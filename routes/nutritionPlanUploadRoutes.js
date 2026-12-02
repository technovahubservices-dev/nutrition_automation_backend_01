const express = require("express");
const multer = require("multer");
const mongoose = require("mongoose");
const path = require("path");

const Customer = require("../models/Customer");
const NutritionPlan = require("../models/NutritionPlan");
const { confirmPlan } = require("../services/nutritionPlanActivation");
const { cleanSchedule, cleanDayMessages } = require("../utils/scheduleValidation");
const { parseScheduleTime } = require("../utils/timeUtils");
const { ApiError, sendApiError } = require("../utils/apiErrors");

const parseNutritionPlanUpload = require("../services/parseNutritionPlanUpload");
const { MAX_UPLOAD_BYTES } = require("../services/nutritionPlanLimits");

const authMiddleware = require("../middleware/authMiddleware");
const requireActiveAdmin = require("../middleware/requireActiveAdmin");

const router = express.Router();

router.use(authMiddleware, requireActiveAdmin);

const FILE_TYPES = new Map([
  [".xlsx", "excel"], [".xls", "excel"], [".csv", "excel"], [".pdf", "pdf"]
]);
const MAX_CONCURRENT_UPLOADS = 2;
let activeUploads = 0;

const receiveUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 1, parts: 2, fieldSize: 128, fieldNameSize: 32 },
  fileFilter: (req, file, callback) => {
    const extension = path.extname(file.originalname).toLowerCase();
    callback(null, FILE_TYPES.has(extension));
  }
}).single("file");

// Upload and parse the preview. Schedules are only created by confirmation.
router.post("/upload", async (req, res) => {
  if (!req.is("multipart/form-data")) {
    return res.status(415).json({ message: "Use multipart/form-data to upload a nutrition plan." });
  }
  if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
    return res.status(503).json({ message: "Nutrition plan uploads are busy. Try again shortly." });
  }

  activeUploads += 1;
  try {
    try {
      await new Promise((resolve, reject) => {
        receiveUpload(req, res, error => error ? reject(error) : resolve());
      });
    } catch (error) {
      if (error.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({ message: "Nutrition plan files must be 8 MiB or less." });
      }
      return res.status(400).json({ message: "Invalid upload. Send one file and one customer ID." });
    }

    if (!req.file) {
      return res.status(400).json({ message: "Select one XLSX, XLS, CSV or PDF nutrition plan file." });
    }

    const { customerId } = req.body;
    if (!mongoose.isObjectIdOrHexString(customerId)) {
      return res.status(400).json({ message: "Invalid customer ID" });
    }
    const customer = await Customer.findById(customerId).select("_id");
    if (!customer) {
      return res.status(404).json({ message: "Customer not found" });
    }

    const extension = path.extname(req.file.originalname).toLowerCase();
    const { status, message, preview } = await parseNutritionPlanUpload(req.file.buffer, extension);
    if (status) return res.status(status).json({ message });

    const plan = await NutritionPlan.create({
      customerId,
      fileName: req.file.originalname,
      fileType: FILE_TYPES.get(extension),
      status: "uploaded"
    });

    return res.status(201).json({
      message: "Nutrition plan uploaded and parsed. Review the preview before confirming.",
      plan,
      preview
    });
  } catch {
    return res.status(500).json({ message: "Failed to upload and parse nutrition plan" });
  } finally {
    activeUploads -= 1;
  }
});

// Confirm admin-reviewed schedule.
router.post("/:planId/confirm", async (req, res) => {
  const { planId } = req.params;
  const { schedules } = req.body || {};
  if (!mongoose.isObjectIdOrHexString(planId)) return res.status(400).json({ message: "Invalid nutrition plan ID" });
  if (!Array.isArray(schedules) || schedules.length === 0) {
    return res.status(400).json({ message: "At least one schedule entry is required" });
  }

  try {
    const keys = new Set();
    const reviewed = schedules.map((row, index) => {
      try {
        const fields = cleanSchedule(row);
        const { hour, minute, second } = parseScheduleTime(fields.time);
        const key = JSON.stringify([fields.startDate, hour, minute, second, fields.activity.toLowerCase()]);
        if (keys.has(key)) throw new ApiError(400, "This activity and time are duplicated for the same start date.");
        keys.add(key);
        return { ...fields, dayMessages: cleanDayMessages(row.dayMessages, fields.durationDays) };
      } catch (error) {
        if (error instanceof ApiError) throw new ApiError(400, "Schedule row " + (index + 1) + ". " + error.message);
        throw error;
      }
    });
    const result = await confirmPlan(planId, reviewed);
    return res.json({ message: "Nutrition plan confirmed and schedule activated successfully", ...result });
  } catch (error) {
    return sendApiError(res, error, "Failed to confirm nutrition plan");
  }
});

module.exports = router;
