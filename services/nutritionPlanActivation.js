const mongoose = require("mongoose");
const Customer = require("../models/Customer");
const NutritionPlan = require("../models/NutritionPlan");
const Schedule = require("../models/Schedule");
const { ApiError } = require("../utils/apiErrors");

const transactionOptions = { readPreference: "primary", readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } };

function confirmPlan(planId, reviewedSchedules) {
  return mongoose.connection.transaction(async session => {
    const plan = await NutritionPlan.findById(planId).session(session);
    if (!plan) throw new ApiError(404, "Nutrition plan not found.");
    if (plan.status !== "uploaded") throw new ApiError(409, "This nutrition plan can no longer be confirmed.");

    // A patient-level write serializes confirmation even when the plans have different IDs.
    // Avoid changing the patient's edit timestamp, which also gates reminder catch-up.
    const customer = await Customer.updateOne({ _id: plan.customerId }, { $inc: { __v: 1 } }, { session, timestamps: false });
    if (!customer.matchedCount) throw new ApiError(404, "Customer not found.");

    // Retain schedule IDs so historical reminders can still be populated.
    await Schedule.updateMany({ customerId: plan.customerId, enabled: true }, { $set: { enabled: false } }, { session });
    const schedules = await Schedule.insertMany(reviewedSchedules.map(schedule => ({
      ...schedule, customerId: plan.customerId, planId: plan._id
    })), { session });
    const updatedPlan = await NutritionPlan.findOneAndUpdate(
      { _id: planId, status: "uploaded" }, { $set: { status: "processed" } }, { session, new: true }
    );
    if (!updatedPlan) throw new ApiError(409, "This nutrition plan can no longer be confirmed.");
    return { plan: updatedPlan, schedules };
  }, transactionOptions);
}

function deletePlan(planId) {
  return mongoose.connection.transaction(async session => {
    const plan = await NutritionPlan.findByIdAndDelete(planId, { session });
    if (!plan) throw new ApiError(404, "Nutrition plan not found");
    const schedules = await Schedule.updateMany(
      { planId, enabled: true }, { $set: { enabled: false } }, { session }
    );
    return { deletedPlanId: String(plan._id), disabledSchedules: schedules.modifiedCount };
  }, transactionOptions);
}

module.exports = { confirmPlan, deletePlan };
