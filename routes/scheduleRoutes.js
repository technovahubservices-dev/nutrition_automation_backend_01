const express = require("express");
const mongoose = require("mongoose");

const Schedule = require("../models/Schedule");
const authMiddleware = require("../middleware/authMiddleware");

const router = express.Router();

router.use(authMiddleware);

// Get all schedules for a customer
// Create a schedule directly from Patient Details
router.post("/customer/:customerId", async (req, res) => {
  try {
    const { customerId } = req.params;
    const { planId, time, activity, message, startDate, durationDays, whatsappEnabled, enabled } = req.body;

    if (!mongoose.Types.ObjectId.isValid(customerId)) {
      return res.status(400).json({ message: "Invalid customer ID" });
    }
    if (planId && !mongoose.Types.ObjectId.isValid(planId)) {
      return res.status(400).json({ message: "Invalid nutrition plan ID" });
    }

    const cleanTime = String(time || "").trim();
    const cleanActivity = String(activity || "").trim();
    const cleanMessage = String(message || cleanActivity).trim();
    if (!cleanTime || !cleanActivity || !cleanMessage) {
      return res.status(400).json({ message: "Time, activity, and message are required" });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(startDate || ""))) {
      return res.status(400).json({ message: "startDate must use YYYY-MM-DD" });
    }
    const days = Number(durationDays);
    if (!Number.isInteger(days) || days < 1) {
      return res.status(400).json({ message: "durationDays must be a positive whole number" });
    }

    const payload = {
      customerId,
      time: cleanTime,
      activity: cleanActivity,
      message: cleanMessage,
      repeat: "daily",
      startDate: String(startDate),
      durationDays: days,
      whatsappEnabled: whatsappEnabled !== false,
      enabled: enabled !== false
    };
    if (planId) payload.planId = planId;

    const schedule = await Schedule.create(payload);
    return res.status(201).json({ message: "Schedule created successfully", schedule });
  } catch (error) {
    return res.status(400).json({ message: "Failed to create schedule", error: error.message });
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
      message: "Failed to get schedules",
      error: error.message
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
      message: "Failed to get schedule",
      error: error.message
    });
  }
});

// Update schedule
router.put("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid schedule ID"
      });
    }

    const allowedFields = [
      "time", "activity", "message", "repeat", "startDate",
      "durationDays", "whatsappEnabled", "enabled"
    ];
    const updates = {};
    for (const field of allowedFields) {
      if (Object.prototype.hasOwnProperty.call(req.body, field)) {
        updates[field] = req.body[field];
      }
    }

    if (updates.startDate && !/^\d{4}-\d{2}-\d{2}$/.test(String(updates.startDate))) {
      return res.status(400).json({ message: "startDate must use YYYY-MM-DD" });
    }

    if (updates.durationDays !== undefined) {
      const days = Number(updates.durationDays);
      if (!Number.isInteger(days) || days < 1) {
        return res.status(400).json({ message: "durationDays must be a positive whole number" });
      }
      updates.durationDays = days;
    }

    const schedule = await Schedule.findByIdAndUpdate(id, updates, {
      new: true,
      runValidators: true
    });

    if (!schedule) {
      return res.status(404).json({
        message: "Schedule not found"
      });
    }

    res.json({
      message: "Schedule updated successfully",
      schedule
    });
  } catch (error) {
    res.status(500).json({
      message: "Failed to update schedule",
      error: error.message
    });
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
      message: "Failed to delete schedule",
      error: error.message
    });
  }
});

module.exports = router;




