const express = require("express");
const mongoose = require("mongoose");

const Customer = require("../models/Customer");
const authMiddleware = require("../middleware/authMiddleware");
const requireActiveAdmin = require("../middleware/requireActiveAdmin");
const { QuestionnaireValidationError, pickCustomerFields, toCustomerUpdate } = require("../utils/healthAssessmentValidation");
const {
  isWhatsAppSendEnabled,
  sendWhatsAppMessage,
  WhatsAppSendError
} = require("../services/whatsappService");

const router = express.Router();

router.use(authMiddleware, requireActiveAdmin);

// Create customer
// Create customer
router.post("/", async (req, res) => {
  try {
    const customer = await Customer.create(pickCustomerFields(req.body));


    const optedIn = customer.active && customer.whatsappOptIn === true;
    let whatsappResult = {
      sent: false,
      skipped: true,
      reason: optedIn ? "WhatsApp sending is disabled." : "Customer has not opted in to WhatsApp."
    };

    const welcomeEnabled = process.env.WHATSAPP_WELCOME_ENABLED?.trim().toLowerCase() === "true";
    if (optedIn && welcomeEnabled && isWhatsAppSendEnabled()) {
      try {
        const { whatsappMessageId } = await sendWhatsAppMessage({
          sendNumber: customer.whatsappNumber
        });
        whatsappResult = { sent: true, skipped: false, messageId: whatsappMessageId };
      } catch (error) {
        whatsappResult = {
          sent: false,
          skipped: error instanceof WhatsAppSendError
            && ["disabled", "configuration"].includes(error.code),
          reason: error instanceof WhatsAppSendError ? error.message : "WhatsApp send failed."
        };
      }
    }

    res.status(201).json({
      message: "Customer created successfully",
      customer,
      whatsapp: whatsappResult
    });
  } catch (error) {
    if (error instanceof QuestionnaireValidationError || error.name === "ValidationError" || error.name === "CastError") {
      return res.status(400).json({ message: "Invalid patient or health assessment." });
    }
    res.status(500).json({
      message: "Failed to create customer"
    });
  }
});

// Get all customers
router.get("/", async (req, res) => {
  try {
    const customers = await Customer.find().select("-healthAssessment").sort({ createdAt: -1 });

    res.json(customers);
  } catch (error) {
    res.status(500).json({
      message: "Failed to get customers"
    });
  }
});

// Get customer by ID
router.get("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid customer ID"
      });
    }

    const customer = await Customer.findById(id);

    if (!customer) {
      return res.status(404).json({
        message: "Customer not found"
      });
    }

    res.json(customer);
  } catch (error) {
    res.status(500).json({
      message: "Failed to get customer"
    });
  }
});

// Update customer
router.put("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid customer ID"
      });
    }

    const customer = await Customer.findByIdAndUpdate(
      id,
      toCustomerUpdate(pickCustomerFields(req.body, { partial: true })),
      {
        new: true,
        runValidators: true
      }
    );

    if (!customer) {
      return res.status(404).json({
        message: "Customer not found"
      });
    }

    res.json({
      message: "Customer updated successfully",
      customer
    });
  } catch (error) {
    if (error instanceof QuestionnaireValidationError || error.name === "ValidationError" || error.name === "CastError") {
      return res.status(400).json({ message: "Invalid patient or health assessment." });
    }
    res.status(500).json({
      message: "Failed to update customer"
    });
  }
});

// Delete customer
router.delete("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid customer ID"
      });
    }

    const customer = await Customer.findByIdAndDelete(id);

    if (!customer) {
      return res.status(404).json({
        message: "Customer not found"
      });
    }

    res.json({
      message: "Customer deleted successfully"
    });
  } catch (error) {
    res.status(500).json({
      message: "Failed to delete customer"
    });
  }
});

module.exports = router;
