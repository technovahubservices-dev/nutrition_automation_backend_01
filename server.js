require("dotenv").config();

const express = require("express");
const browserCors = require("./middleware/browserCors");

const connectDB = require("./config/db");
const initializeAdmin = require("./utils/initAdmin");

const customerRoutes = require("./routes/customerRoutes");
const patientDocumentRoutes = require("./routes/patientDocumentRoutes");
const patientProfilePhotoRoutes = require("./routes/patientProfilePhotoRoutes");
const googleDriveRoutes = require("./routes/googleDriveRoutes");
const nutritionPlanRoutes = require("./routes/nutritionPlanRoutes");
const nutritionPlanUploadRoutes = require("./routes/nutritionPlanUploadRoutes");
const scheduleRoutes = require("./routes/scheduleRoutes");
const reminderRoutes = require("./routes/reminderRoutes");
const authRoutes = require("./routes/authRoutes");
const contactRoutes = require("./routes/contactRoutes");
const whatsappRoutes = require("./routes/whatsapproutes");
const whatsappWebhookRoutes = require("./routes/whatsappWebhookRoutes");
const ReminderLog = require("./models/ReminderLog");
const { isWhatsAppSendEnabled } = require("./services/whatsappService");

const { startScheduler } = require("./services/scheduler");

const app = express();

const PORT = process.env.PORT || 5000;

// Middleware
app.use(browserCors());
app.use("/api/whatsapp/webhook", whatsappWebhookRoutes);
app.use(express.json());

// Routes
app.use("/api/auth", authRoutes);
app.use("/api/contact-enquiries", contactRoutes);
app.use("/api/customers/:patientId/documents", patientDocumentRoutes);
app.use("/api/customers/:patientId/profile-photo", patientProfilePhotoRoutes);
app.use("/api/google-drive", googleDriveRoutes);
app.use("/api/customers", customerRoutes);
app.use("/api/nutrition-plans", nutritionPlanRoutes);
app.use("/api/nutrition-plans", nutritionPlanUploadRoutes);
app.use("/api/schedules", scheduleRoutes);
app.use("/api/reminders", reminderRoutes);
app.use("/api/whatsapp", whatsappRoutes);

// Handle body parsing failures without returning raw request excerpts or stack traces.
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.status === 413) return res.status(413).json({ message: "Request body is too large." });
  if (error.status === 400) return res.status(400).json({ message: "Invalid request body." });
  if (error.status === 415) return res.status(415).json({ message: "Unsupported request content." });
  console.error("Unexpected API request failure.");
  return res.status(500).json({ message: "Unexpected server error." });
});

// Test route
app.get("/", (req, res) => {
  res.json({
    message: "Holistic Healthnook Backend is running"
  });
});

const startServer = async () => {
  try {
    await connectDB();
    await initializeAdmin();
    if (isWhatsAppSendEnabled()) await ReminderLog.createIndexes();

    return app.listen(PORT, () => {
      console.log(`Server running on http://localhost:${PORT}`);

      startScheduler();
    });
  } catch {
    console.error("Server startup failed.");
    process.exitCode = 1;
    // A failed index check must not leave an enabled sender running.
    await ReminderLog.db.close().catch(() => {});
  }
};

if (require.main === module) startServer();

module.exports = { app, startServer };

