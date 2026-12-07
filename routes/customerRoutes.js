const express = require("express");
const mongoose = require("mongoose");

const Customer = require("../models/Customer");
const PatientDocument = require("../models/PatientDocument");
const PatientDeletionJob = require("../models/PatientDeletionJob");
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
    const customers = await Customer.find({ deletionPending: { $ne: true } })
      .select("-healthAssessment")
      .sort({ createdAt: -1 });

    res.json(customers.map(customer => {
      const value = customer.toObject ? customer.toObject() : customer;
      if (customer.toObject) value.profilePhotoUrl = `/api/customers/${customer._id}/profile-photo/content`;
      return value;
    }));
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

    const customer = await Customer.findById(id).select("+deletionPending");

    if (!customer || customer.deletionPending) {
      return res.status(404).json({
        message: "Customer not found"
      });
    }

    const responseCustomer = customer.toObject ? customer.toObject() : { ...customer };
    delete responseCustomer.deletionPending;
    delete responseCustomer.documentOperationToken;
    delete responseCustomer.documentOperationExpiresAt;
    responseCustomer.profilePhotoUrl = `/api/customers/${id}/profile-photo/content`;
    res.json(responseCustomer);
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

    const customer = await Customer.findOneAndUpdate(
      { _id: id, deletionPending: { $ne: true } },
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
  let job;
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid customer ID"
      });
    }

    const customer = await Customer.findById(id).select("+deletionPending +documentOperationExpiresAt");
    if (!customer) {
      return res.status(404).json({
        message: "Customer not found"
      });
    }

    if (customer.deletionPending) {
      return res.status(202).json({ message: "Patient deletion is already queued." });
    }

    const patientDocuments = await PatientDocument.find({
      patientId: id,
      status: { $in: ["uploading", "active", "deleting"] },
    }).select("+driveFileId +storageKey").lean();

    job = await PatientDeletionJob.create({
      patientId: id,
      driveFileIds: patientDocuments.filter(document => document.driveFileId && document.storageProvider === "google-drive").map(document => document.driveFileId),
      storageKeys: patientDocuments.filter(document => !document.driveFileId && (document.storageProvider === "s3" || document.storageProvider === "legacy-s3" || document.storageKey)).map(document => document.storageKey),
      status: "prepared",
      nextAttemptAt: new Date(Date.now() + 60_000),
    });

    const now = new Date();
    const marked = await Customer.findOneAndUpdate(
      {
        _id: id,
        deletionPending: { $ne: true },
        $or: [
          { documentOperationExpiresAt: { $exists: false } },
          { documentOperationExpiresAt: { $lte: now } },
        ],
      },
      {
        $set: { deletionPending: true, active: false },
        $unset: { documentOperationToken: "", documentOperationExpiresAt: "" },
      },
      { new: true },
    ).select("+deletionPending");

    if (!marked) {
      const current = await Customer.findById(id).select("+deletionPending +documentOperationExpiresAt");
      await PatientDeletionJob.deleteOne({ _id: job._id, status: "prepared" });
      if (current?.deletionPending) return res.status(202).json({ message: "Patient deletion is already queued." });
      return res.status(409).json({ message: "A document upload is in progress. Try deleting the patient again shortly." });
    }

    await PatientDocument.updateMany(
      { patientId: id, status: "active" },
      { $set: { status: "deleting" } },
    );
    await PatientDeletionJob.updateOne(
      { _id: job._id, status: "prepared" },
      { $set: { status: "pending", nextAttemptAt: new Date() } },
    );

    return res.status(202).json({ message: "Patient deletion and private document cleanup have been queued." });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(202).json({ message: "Patient deletion is already queued." });
    }
    if (typeof job !== "undefined" && job) {
      // The prepared job lets the cleanup worker recover safely if the patient was marked first.
      return res.status(202).json({ message: "Patient deletion and private document cleanup have been queued." });
    }
    res.status(500).json({
      message: "Failed to delete customer"
    });
  }
});

module.exports = router;
