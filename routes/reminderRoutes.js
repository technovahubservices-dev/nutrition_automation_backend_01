const express = require("express");
const mongoose = require("mongoose");
const ReminderLog = require("../models/ReminderLog");
const authMiddleware = require("../middleware/authMiddleware");
const requireActiveAdmin = require("../middleware/requireActiveAdmin");

const router = express.Router();
router.use(authMiddleware, requireActiveAdmin);

router.get("/customer/:customerId", async (req, res) => {
  try {
    const { customerId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(customerId)) {
      return res.status(400).json({ message: "Invalid customer ID" });
    }
    const reminders = await ReminderLog.find({ customerId })
      .select("-error")
      .populate("scheduleId")
      .sort({ triggeredAt: -1 });
    return res.json(reminders);
  } catch (error) {
    return res.status(500).json({ message: "Failed to get reminders" });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid reminder ID" });
    }
    const reminder = await ReminderLog.findById(id)
      .select("-error")
      .populate("scheduleId")
      .populate("customerId");
    if (!reminder) return res.status(404).json({ message: "Reminder not found" });
    return res.json(reminder);
  } catch (error) {
    return res.status(500).json({ message: "Failed to get reminder" });
  }
});

module.exports = router;
