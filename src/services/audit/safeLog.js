// Scrubbed error logging for the audit feature: error name + a short message
// only — never the error object, stack, document or request values.
const MAX_MESSAGE = 200;

const logAuditError = (label, err) => {
  try {
    const name = (err && err.name) || "Error";
    const message = String((err && err.message) || "").slice(0, MAX_MESSAGE);
    console.error(`[audit] ${label}: ${name}${message ? ` - ${message}` : ""}`);
  } catch {
    // logging must never throw
  }
};

module.exports = { logAuditError };
