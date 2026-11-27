// Read/display only: turns an audit row's (already redacted) `changes`
// array into one readable line, e.g.
//   "Address: 1 Main St → 2 Main St; Status: Active → Deactivated"
//
// Never throws — any problem yields "" (or a humanized label) so the audit
// feed itself can never fail because of a summary.
const FormTemplate = require("../../models/FormTemplate");
const { REDACTED } = require("./redact");
const { logAuditError } = require("./safeLog");

const MAX_FIELDS = 5;
const MAX_VALUE_CHARS = 60;
const EMPTY = "—";
const TEMPLATE_TTL_MS = 5 * 60 * 1000;
const TEMPLATE_TYPES = ["building", "portfolio"];
const SKIP_FIELD_TYPES = ["section", "card"];

// ── Template labels (cached per form type) ──────────────────────────────────
// formType → { at, promise<Map<name, label>> }
const labelCache = new Map();

const loadLabels = async (formType) => {
  const template = await FormTemplate.findOne({ formType, isActive: true })
    .select("fields.name fields.label fields.type")
    .lean();

  const labels = new Map();
  for (const f of template?.fields || []) {
    if (!f?.name || !f?.label || SKIP_FIELD_TYPES.includes(f.type)) continue;
    labels.set(String(f.name), String(f.label).trim());
  }
  return labels;
};

const getTemplateLabels = async (entityType) => {
  if (!TEMPLATE_TYPES.includes(entityType)) return null;

  const cached = labelCache.get(entityType);
  if (cached && Date.now() - cached.at < TEMPLATE_TTL_MS) return cached.promise;

  const promise = loadLabels(entityType).catch((err) => {
    logAuditError("template labels failed", err);
    labelCache.delete(entityType); // retry next time
    return null;
  });
  labelCache.set(entityType, { at: Date.now(), promise });
  return promise;
};

// ── Labels ──────────────────────────────────────────────────────────────────
const stripPrefix = (field) => String(field || "").replace(/^formData\./, "");

const humanize = (field) => {
  const words = stripPrefix(field)
    .replace(/[._-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (!words.length) return "Field";
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
};

const labelFor = (field, templateLabels) => {
  const key = stripPrefix(field);
  return templateLabels?.get(key) || humanize(field);
};

// ── Values ──────────────────────────────────────────────────────────────────
const isEmpty = (v) =>
  v === null || v === undefined || (typeof v === "string" && v.trim() === "");

const isObjectIdLike = (v) =>
  (v && typeof v === "object" && v._bsontype === "ObjectId") ||
  (typeof v === "string" && /^[a-f0-9]{24}$/i.test(v));

const isComplex = (v) =>
  !isEmpty(v) &&
  (Array.isArray(v) ||
    isObjectIdLike(v) ||
    (typeof v === "object" && !(v instanceof Date)));

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

const formatDate = (d) =>
  d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });

const capText = (s) =>
  s.length > MAX_VALUE_CHARS ? `${s.slice(0, MAX_VALUE_CHARS)}…` : s;

const formatValue = (v) => {
  if (isEmpty(v)) return EMPTY;
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? EMPTY : formatDate(v);
  }
  if (typeof v === "string") {
    const s = v.trim();
    if (ISO_DATE.test(s)) {
      const d = new Date(s);
      if (!Number.isNaN(d.getTime())) return formatDate(d);
    }
    return capText(s);
  }
  return capText(String(v).trim());
};

// ── Equality (by value; key order and empty-ish values don't matter) ────────
const stableStringify = (v) => {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (v._bsontype === "ObjectId") return JSON.stringify(String(v));
  if (typeof v.toJSON === "function" && !Array.isArray(v)) {
    const j = v.toJSON();
    if (j !== v) return stableStringify(j);
  }
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`;
};

const sameValue = (a, b) => {
  // Masked values hide the real ones — a recorded change to a redacted
  // field always counts as a change
  if (a === REDACTED || b === REDACTED) return false;
  if (isEmpty(a) && isEmpty(b)) return true;
  try {
    return stableStringify(a) === stableStringify(b);
  } catch {
    return false;
  }
};

// ── Line per change ─────────────────────────────────────────────────────────
const describeChange = (change, templateLabels) => {
  const label = labelFor(change.field, templateLabels);
  const { oldValue, newValue } = change;

  if (oldValue === REDACTED || newValue === REDACTED) return `${label} changed`;
  if (isComplex(oldValue) || isComplex(newValue)) return `${label} updated`;
  return `${label}: ${formatValue(oldValue)} → ${formatValue(newValue)}`;
};

/**
 * @param {Array<{field, oldValue, newValue}>} changes  redacted, as stored
 * @param {{ entityType?: string }} [opts]
 * @returns {Promise<string>} "" when nothing really changed
 */
const buildChangeSummary = async (changes, { entityType } = {}) => {
  try {
    if (!Array.isArray(changes) || !changes.length) return "";

    const real = changes.filter(
      (c) => c && c.field && !sameValue(c.oldValue, c.newValue),
    );
    if (!real.length) return "";

    let templateLabels = null;
    try {
      templateLabels = await getTemplateLabels(entityType);
    } catch {
      templateLabels = null;
    }

    const lines = real
      .slice(0, MAX_FIELDS)
      .map((c) => describeChange(c, templateLabels));
    if (real.length > MAX_FIELDS) lines.push(`and ${real.length - MAX_FIELDS} more`);

    return lines.join("; ");
  } catch (err) {
    logAuditError("change summary failed", err);
    return "";
  }
};

module.exports = { buildChangeSummary, humanize, formatValue };
