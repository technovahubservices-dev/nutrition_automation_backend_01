const express = require("express");
const mongoose = require("mongoose");
const NutritionPlan = require("../models/NutritionPlan");
const authMiddleware = require("../middleware/authMiddleware");
const requireActiveAdmin = require("../middleware/requireActiveAdmin");
const Customer = require("../models/Customer");
const { deletePlan } = require("../services/nutritionPlanActivation");
const { sendApiError } = require("../utils/apiErrors");

const router = express.Router();

router.use(authMiddleware, requireActiveAdmin);

// Create nutrition plan
router.post("/", async (req, res) => {
  try {
    const {
      customerId,
      fileName,
      fileType,
      fileUrl
    } = req.body;

    if (!mongoose.Types.ObjectId.isValid(customerId)) {
      return res.status(400).json({
        message: "Invalid customer ID"
      });
    }

    const customer = await Customer.findById(customerId);

    if (!customer) {
      return res.status(404).json({
        message: "Customer not found"
      });
    }

    if (!fileName || !fileType) {
      return res.status(400).json({
        message: "fileName and fileType are required"
      });
    }

    if (!["excel", "pdf"].includes(fileType)) {
      return res.status(400).json({
        message: "fileType must be excel or pdf"
      });
    }

    const plan = await NutritionPlan.create({
      customerId,
      fileName,
      fileType,
      fileUrl
    });

    res.status(201).json({
      message: "Nutrition plan created successfully",
      plan
    });
  } catch (error) {
    res.status(500).json({
      message: "Failed to create nutrition plan"
    });
  }
});

// Get all nutrition plans
router.get("/", async (req, res) => {
  try {
    const plans = await NutritionPlan.find().sort({ createdAt: -1 }).lean();

    // Legacy rows may contain values that cannot be resolved as customer references.
    for (const plan of plans) {
      if (!mongoose.isObjectIdOrHexString(plan.customerId)) plan.customerId = null;
    }
    await NutritionPlan.populate(plans, {
      path: "customerId",
      select: "name phone whatsappNumber",
      options: { lean: true }
    });

    res.json(plans);
  } catch (error) {
    res.status(500).json({
      message: "Failed to get nutrition plans"
    });
  }
});
// Get plans for a customer
router.get("/customer/:customerId", async (req, res) => {
  try {
    const { customerId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(customerId)) {
      return res.status(400).json({
        message: "Invalid customer ID"
      });
    }

    const plans = await NutritionPlan.find({
      customerId
    }).sort({ createdAt: -1 });

    res.json(plans);
  } catch (error) {
    res.status(500).json({
      message: "Failed to get nutrition plans"
    });
  }
});

// Delete only the selected nutrition plan.
router.delete("/:id", async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isObjectIdOrHexString(id)) {
    return res.status(400).json({ message: "Invalid nutrition plan ID" });
  }

  try {
    return res.json(await deletePlan(id));
  } catch (error) {
    return sendApiError(res, error, "Failed to delete nutrition plan");
  }
});

module.exports = router;



