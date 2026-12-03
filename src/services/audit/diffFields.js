// Pure, in-memory diff helpers for audit `changes` — no DB access.
//
//   diffFields(before, after, keys)   compares top-level fields
//   diffFormDoc(before, after, keys)  same, but reads `formData.<key>` first
//                                     (falls back to the top-level field)
//
// Rules
//   - values compared by value: refs/populated docs as id strings, dates as
//     ISO, arrays/objects via stable JSON, ""/null/undefined all "empty"
//   - fileUrl → { field: "attachment", oldValue: Yes/No, newValue: Yes/No }
//     (the URL itself is never stored)
//   - free-text fields → recorded as changed without values
//   - refs are stored as id strings; everything else as plain values
//     (redact.js still runs on the result before save)
const { REDACTED } = require("./redact");

// field name → audit field it is recorded as (boolean presence only)
const ATTACHMENT_FIELDS = { fileUrl: "attachment" };

// Array fields recorded as a count only (e.g. 2 → 3) — never URLs / names
const COUNT_ONLY_FIELDS = new Set(["attachments"]);

// Free-text fields: "changed", never the text
const TEXT_ONLY_FIELDS = new Set([
  "description",
  "notes",
  "closingComments",
  "reopenComments",
]);

const WO_AUDIT_FIELDS = [
  "workOrderType",
  "category",
  "building",
  "unit",
  "description",
  "dueDate",
  "keyIssued",
  "status",
  "dynamicStatus",
  "vendor",
  "assignedCompany",
  "fileUrl",
  "attachments",
];

const SA_AUDIT_FIELDS = [
  "category",
  "building",
  "unit",
  "description",
  "startDate",
  "endDate",
  "recurringSchedule",
  "status",
  "vendor",
  "assignedCompany",
  "fileUrl",
  "attachments",
];

const IR_AUDIT_FIELDS = [
  "inspectionType",
  "building",
  "unit",
  "assignedTo",
  "keyIssued",
  "dueDate",
  "scheduleDate",
  "status",
  "inspectionColour",
  "notes",
];

const TASK_AUDIT_FIELDS = [
  "category",
  "description",
  "tags",
  "assignedTo",
  "dueDate",
  "taskColor",
  "attachments",
];

const TODO_AUDIT_FIELDS = [
  "category",
  "description",
  "tags",
  "assignedTo",
  "todoColor",
  "attachments",
];

const isEmpty = (v) =>
  v === null || v === undefined || (typeof v === "string" && v.trim() === "");

const isRef = (v) =>
  v &&
  typeof v === "object" &&
  (v._bsontype === "ObjectId" || (v._id && v._id._bsontype === "ObjectId"));

// Plain, storable value (refs → id string, mongoose arrays/docs → plain)
const toPlain = (v) => {
  if (isEmpty(v)) return null;
  if (isRef(v)) return String(v._bsontype === "ObjectId" ? v : v._id);
  if (v instanceof Date) return v;
  if (Array.isArray(v)) return Array.from(v, toPlain);
  if (typeof v === "object") {
    const obj = typeof v.toObject === "function" ? v.toObject() : v;
    const out = {};
    for (const [k, val] of Object.entries(obj)) out[k] = toPlain(val);
    return out;
  }
  return v;
};

// Stable comparison key
const toKey = (v) => {
  const p = toPlain(v);
  if (p === null) return "null";
  if (p instanceof Date) return JSON.stringify(p.toISOString());
  if (typeof p !== "object") return JSON.stringify(p);
  const stable = (x) => {
    if (x instanceof Date) return JSON.stringify(x.toISOString());
    if (Array.isArray(x)) return `[${x.map(stable).join(",")}]`;
    if (x && typeof x === "object") {
      return `{${Object.keys(x)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${stable(x[k])}`)
        .join(",")}}`;
    }
    return JSON.stringify(x ?? null);
  };
  return stable(p);
};

const buildChange = (key, oldRaw, newRaw) => {
  if (toKey(oldRaw) === toKey(newRaw)) return null;

  if (ATTACHMENT_FIELDS[key]) {
    const oldHas = !isEmpty(oldRaw);
    const newHas = !isEmpty(newRaw);
    // File replaced (present before and after) → "Attachment changed"
    if (oldHas && newHas) {
      return { field: ATTACHMENT_FIELDS[key], oldValue: REDACTED, newValue: REDACTED };
    }
    return { field: ATTACHMENT_FIELDS[key], oldValue: oldHas, newValue: newHas };
  }

  if (COUNT_ONLY_FIELDS.has(key)) {
    const count = (v) => (Array.isArray(v) ? v.length : 0);
    return { field: key, oldValue: count(oldRaw), newValue: count(newRaw) };
  }

  if (TEXT_ONLY_FIELDS.has(key)) {
    return { field: key, oldValue: REDACTED, newValue: REDACTED };
  }

  return { field: key, oldValue: toPlain(oldRaw), newValue: toPlain(newRaw) };
};

const diffWith = (read) => (before, after, keys) => {
  try {
    if (!Array.isArray(keys) || !keys.length) return [];
    const changes = [];
    for (const key of new Set(keys)) {
      const change = buildChange(key, read(before, key), read(after, key));
      if (change) changes.push(change);
    }
    return changes;
  } catch {
    return []; // a diff problem must never affect the request
  }
};

const readTop = (obj, key) => (obj ? obj[key] : undefined);

const readForm = (obj, key) => {
  if (!obj) return undefined;
  const form = obj.formData;
  if (form && typeof form === "object" && key in form) return form[key];
  return obj[key];
};

const diffFields = diffWith(readTop);
const diffFormDoc = diffWith(readForm);

module.exports = {
  diffFields,
  diffFormDoc,
  WO_AUDIT_FIELDS,
  SA_AUDIT_FIELDS,
  IR_AUDIT_FIELDS,
  TASK_AUDIT_FIELDS,
  TODO_AUDIT_FIELDS,
};
