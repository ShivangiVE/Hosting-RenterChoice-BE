const mongoose = require("mongoose");
const EmailJob = require("../models/EmailJob");
const { encryptField } = require("../utils/fieldEncryption");
const {
  EMAIL_TEMPLATE_NAMES,
  getTemplate,
} = require("./email/templateRegistry");

const EMAIL_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

// "a@x.com, b@y.com" or ["a@x.com"] → "a@x.com,b@y.com"; null if any is invalid
const normalizeRecipients = (to) => {
  const list = (Array.isArray(to) ? to : String(to || "").split(","))
    .map((e) => String(e || "").trim().toLowerCase())
    .filter(Boolean);
  if (!list.length || !list.every((e) => EMAIL_RE.test(e))) return null;
  return [...new Set(list)].join(",");
};

const toObjectIdOrNull = (id) =>
  id && mongoose.isValidObjectId(id) ? id : null;

/**
 * Queues one email; the emailQueue job sends it within about a minute.
 * Throws on an unknown template / bad address / missing encryption key, so
 * the caller finds out immediately. Returns the EmailJob id.
 * `data` is never logged and is stored encrypted.
 */
async function enqueueEmail({
  to,
  template,
  data = {},
  userId = null,
  relatedRun = null,
} = {}) {
  if (!getTemplate(template)) {
    throw new Error(`Unknown email template: ${template}`);
  }
  const recipients = normalizeRecipients(to);
  if (!recipients) {
    throw new Error("enqueueEmail: a valid recipient address is required");
  }

  const job = await EmailJob.create({
    to: recipients,
    template,
    dataEncrypted: encryptField(JSON.stringify(data ?? {})),
    userId: toObjectIdOrNull(userId),
    relatedRun: toObjectIdOrNull(relatedRun),
  });
  return job._id;
}

module.exports = { enqueueEmail, EMAIL_TEMPLATE_NAMES, getTemplate };
