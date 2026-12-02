const express = require("express");
const mongoose = require("mongoose");

const Schedule = require("../models/Schedule");
const { cleanSchedule, validateScheduleReferences } = require("../utils/scheduleValidation");
const { ApiError, sendApiError } = require("../utils/apiErrors");
const authMiddleware = require("../middleware/authMiddleware");
const requireActiveAdmin = require("../middleware/requireActiveAdmin");

const router = express.Router();

router.use(authMiddleware, requireActiveAdmin);

// Create a schedule directly from Patient Details.
router.post("/customer/:customerId", async (req, res) => {
  try {
    const { customerId } = req.params;
    const { planId } = req.body || {};
    const fields = cleanSchedule(req.body);
    await validateScheduleReferences(customerId, planId);
    const schedule = await Schedule.create({ ...fields, customerId, planId });
    return res.status(201).json({ message: "Schedule created successfully", schedule });
  } catch (error) {
    return sendApiError(res, error, "Failed to create schedule");
  }
});

router.get("/customer/:customerId", async (req, res) => {
  try {
    const { customerId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(customerId)) {
      return res.status(400).json({
        message: "Invalid customer ID"
      });
    }

    const schedules = await Schedule.find({
      customerId
    }).sort({ time: 1 });

    res.json(schedules);
  } catch (error) {
    res.status(500).json({
      message: "Failed to get schedules"
    });
  }
});

// Get one schedule
router.get("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid schedule ID"
      });
    }

    const schedule = await Schedule.findById(id);

    if (!schedule) {
      return res.status(404).json({
        message: "Schedule not found"
      });
    }

    res.json(schedule);
  } catch (error) {
    res.status(500).json({
      message: "Failed to get schedule"
    });
  }
});

// Update schedule after validating the resulting timing and its existing associations.
router.put("/:id", async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isObjectIdOrHexString(id)) return res.status(400).json({ message: "Invalid schedule ID" });

  try {
    const existing = await Schedule.findById(id).lean();
    if (!existing) throw new ApiError(404, "Schedule not found.");
    const fields = ["time", "activity", "message", "repeat", "startDate", "durationDays", "whatsappEnabled", "enabled"];
    const updates = fields.filter(field => Object.hasOwn(req.body || {}, field));
    const candidate = { ...existing, ...Object.fromEntries(updates.map(field => [field, req.body[field]])) };
    const cleaned = cleanSchedule(candidate, { allowUndated: !updates.includes("startDate") && !updates.includes("durationDays") });
    if (cleaned.enabled !== false) await validateScheduleReferences(existing.customerId, existing.planId);
    const schedule = await Schedule.findOneAndUpdate(
      { _id: id, updatedAt: existing.updatedAt ?? null },
      { $set: Object.fromEntries(updates.map(field => [field, cleaned[field] ?? null])) },
      { new: true, runValidators: true }
    );
    if (!schedule) throw new ApiError(409, "Schedule changed. Refresh and try again.");
    return res.json({ message: "Schedule updated successfully", schedule });
  } catch (error) {
    return sendApiError(res, error, "Failed to update schedule");
  }
});

// Delete schedule
router.delete("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid schedule ID"
      });
    }

    const schedule = await Schedule.findByIdAndDelete(id);

    if (!schedule) {
      return res.status(404).json({
        message: "Schedule not found"
      });
    }

    res.json({
      message: "Schedule deleted successfully"
    });
  } catch (error) {
    res.status(500).json({
      message: "Failed to delete schedule"
    });
  }
});

module.exports = router;




