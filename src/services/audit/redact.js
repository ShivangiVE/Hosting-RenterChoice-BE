// Masks sensitive values in audit `changes` before they are stored.
//
// A key is sensitive when its name contains one of:
//   lockCode, keyNumber, password, token, secret, institutionNumber,
//   transit (not "transition"), accountNumber (not accountNumberLast4)
// Matching is case-insensitive and also applies to dotted field names
// ("formData.lockCode") and to keys nested inside object values.
//
// Every stored value is also capped in size.

const REDACTED = "[redacted]";
const MAX_VALUE_CHARS = 2000;
const MAX_DEPTH = 6;

const SENSITIVE_KEY =
  /lockcode|keynumber|password|token|secret|institutionnumber|transit(?!ion)|accountnumber(?!last4)/i;

const isSensitiveKey = (key) => SENSITIVE_KEY.test(String(key || ""));

const isPlainObject = (v) => {
  if (v === null || typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

// Mask sensitive keys inside objects/arrays; leave ObjectIds, Dates etc. as-is
const maskDeep = (value, depth = 0) => {
  if (value === null || value === undefined) return value;

  // Mongoose documents / subdocuments → plain data first
  if (
    typeof value === "object" &&
    typeof value.toObject === "function" &&
    !value._bsontype
  ) {
    value = value.toObject();
  }

  if (depth >= MAX_DEPTH) return value;

  if (Array.isArray(value)) return value.map((v) => maskDeep(v, depth + 1));

  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSensitiveKey(k) && v !== null && v !== undefined
        ? REDACTED
        : maskDeep(v, depth + 1);
    }
    return out;
  }

  return value;
};

const capValue = (value) => {
  if (value === null || value === undefined) return value;

  if (typeof value === "string") {
    return value.length > MAX_VALUE_CHARS
      ? `${value.slice(0, MAX_VALUE_CHARS)}…[truncated]`
      : value;
  }

  if (typeof value === "object") {
    let json;
    try {
      json = JSON.stringify(value);
    } catch {
      return "[unserializable]";
    }
    if (json && json.length > MAX_VALUE_CHARS) {
      return `${json.slice(0, MAX_VALUE_CHARS)}…[truncated]`;
    }
  }

  return value;
};

const redactValue = (value) => {
  try {
    return capValue(maskDeep(value));
  } catch {
    return "[unserializable]";
  }
};

// changes: [{ field, oldValue, newValue }]
const redactChanges = (changes) => {
  if (!Array.isArray(changes)) return [];

  return changes.map((change) => {
    if (!change || typeof change !== "object") return change;

    const { field, oldValue, newValue, ...rest } = change;
    const sensitive = isSensitiveKey(field);
    const mask = (v) =>
      v === null || v === undefined ? v : sensitive ? REDACTED : redactValue(v);

    const out = { ...rest, field };
    if ("oldValue" in change) out.oldValue = mask(oldValue);
    if ("newValue" in change) out.newValue = mask(newValue);
    return out;
  });
};

module.exports = { redactChanges, redactValue, isSensitiveKey, REDACTED };
