require("dotenv").config();

const express = require("express");
const cors = require("cors");

const connectDB = require("./config/db");
const initializeAdmin = require("./utils/initAdmin");

const customerRoutes = require("./routes/customerRoutes");
const nutritionPlanRoutes = require("./routes/nutritionPlanRoutes");
const nutritionPlanUploadRoutes = require("./routes/nutritionPlanUploadRoutes");
const scheduleRoutes = require("./routes/scheduleRoutes");
const reminderRoutes = require("./routes/reminderRoutes");
const authRoutes = require("./routes/authRoutes");
const whatsappRoutes = require("./routes/whatsapproutes");
const whatsappWebhookRoutes = require("./routes/whatsappWebhookRoutes");
const ReminderLog = require("./models/ReminderLog");
const { isWhatsAppSendEnabled } = require("./services/whatsappService");

const { startScheduler } = require("./services/scheduler");

const app = express();

const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors());
app.use("/api/whatsapp/webhook", whatsappWebhookRoutes);
app.use(express.json());

// Routes
app.use("/api/auth", authRoutes);
app.use("/api/customers", customerRoutes);
app.use("/api/nutrition-plans", nutritionPlanRoutes);
app.use("/api/nutrition-plans", nutritionPlanUploadRoutes);
app.use("/api/schedules", scheduleRoutes);
app.use("/api/reminders", reminderRoutes);
app.use("/api/whatsapp", whatsappRoutes);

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

