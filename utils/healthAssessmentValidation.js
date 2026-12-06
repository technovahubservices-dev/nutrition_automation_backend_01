const Customer = require("../models/Customer");

const assessmentSchema = Customer.schema.path("healthAssessment").schema;
const allowedFields = new Set(Object.keys(assessmentSchema.paths).filter((name) => name !== "_id" && name !== "__v"));

class QuestionnaireValidationError extends Error {
  constructor() {
    super("Invalid patient or health assessment.");
    this.name = "QuestionnaireValidationError";
  }
}

function invalid() {
  throw new QuestionnaireValidationError();
}

function normalizeHealthAssessment(input) {
  if (input === null) invalid();
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid();

  const result = {};
  for (const [name, rawValue] of Object.entries(input)) {
    if (!allowedFields.has(name)) invalid();
    const path = assessmentSchema.path(name);

    if (path.instance === "Number") {
      if (rawValue === "" || rawValue == null) {
        result[name] = null;
        continue;
      }
      if ((typeof rawValue !== "number" && typeof rawValue !== "string") || String(rawValue).trim() === "") invalid();
      const value = Number(rawValue);
      if (!Number.isFinite(value)
          || (path.options.min != null && value < path.options.min)
          || (path.options.max != null && value > path.options.max)) invalid();
      result[name] = value;
      continue;
    }

    if (path.instance === "Boolean") {
      if (rawValue === "" || rawValue == null) result[name] = null;
      else if (typeof rawValue === "boolean") result[name] = rawValue;
      else invalid();
      continue;
    }

    if (path.instance === "Date") {
      if (rawValue === "" || rawValue == null) {
        result[name] = null;
        continue;
      }
      if (typeof rawValue !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(rawValue)) invalid();
      const date = new Date(`${rawValue}T00:00:00.000Z`);
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== rawValue) invalid();
      result[name] = date;
      continue;
    }

    if (path.instance !== "String") invalid();
    if (rawValue == null) {
      result[name] = path.options.enum ? null : "";
      continue;
    }
    if (typeof rawValue !== "string") invalid();
    const value = rawValue.trim();
    const maxLength = Array.isArray(path.options.maxlength) ? path.options.maxlength[0] : path.options.maxlength;
    if (maxLength != null && value.length > maxLength) invalid();
    if (path.options.enum && value === "") {
      result[name] = null;
      continue;
    }
    if (path.options.enum && value !== "" && !path.options.enum.includes(value)) invalid();
    if (name === "referralEmail" && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) invalid();
    result[name] = name === "referralEmail" ? value.toLowerCase() : value;
  }

  // Conditional answers are discarded when their controlling answer is present and not applicable.
  const clearWhen = (controller, applies, dependent) => {
    if (Object.hasOwn(result, controller) && !applies(result[controller])) {
      for (const name of dependent) {
        if (!Object.hasOwn(result, name)) continue;
        const path = assessmentSchema.path(name);
        result[name] = path.instance === "Number" || path.instance === "Boolean" || path.instance === "Date" || path.options.enum ? null : "";
      }
    }
  };
  clearWhen("profession", (value) => value === "Others", ["professionOther"]);
  clearWhen("referralSource", (value) => /friend|family/i.test(value || ""), ["referralName", "referralEmail"]);
  clearWhen("smokes", (value) => value === true, ["smokingPerDay"]);
  clearWhen("maritalStatus", (value) => value === "Married", ["kids"]);
  clearWhen("gender", (value) => value === "Female", ["menstrualCycle"]);
  clearWhen("foodAllergies", (value) => value === true, ["foodAllergyDetails"]);
  clearWhen("alcoholIntake", (value) => value === true, ["alcoholDetails"]);
  clearWhen("aeratedDrinkIntake", (value) => value === true, ["aeratedDrinkDetails"]);
  clearWhen("coffeeTeaIntake", (value) => value === true, ["coffeeTeaDetails"]);

  return result;
}

function pickCustomerFields(body, { partial = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) invalid();
  const keys = ["name", "phone", "email", "whatsappNumber", "whatsappOptIn", "timezone", "active"];
  const result = {};
  for (const name of keys) {
    if (Object.hasOwn(body, name)) result[name] = body[name];
    else if (!partial && ["name", "phone", "whatsappNumber"].includes(name)) result[name] = undefined;
  }
  if (Object.hasOwn(body, "healthAssessment")) result.healthAssessment = normalizeHealthAssessment(body.healthAssessment);
  return result;
}

function toCustomerUpdate(fields) {
  const update = {};
  const assessment = fields.healthAssessment;
  delete fields.healthAssessment;
  for (const [name, value] of Object.entries(fields)) update[name] = value;
  if (assessment) {
    for (const [name, value] of Object.entries(assessment)) update[`healthAssessment.${name}`] = value;
  }
  return update;
}

module.exports = { QuestionnaireValidationError, normalizeHealthAssessment, pickCustomerFields, toCustomerUpdate };
