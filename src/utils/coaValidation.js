const { ACCOUNT_TYPES } = require("../constants/coaConstants");

const validateAccountNumber = (accountType, accountNumber) => {
  return String(accountNumber)[0] === ACCOUNT_TYPES[accountType]?.prefix;
};

// =========================
// User-friendly validation helpers (create / update)
// =========================

const ACCOUNT_TYPE_LABELS = {
  BANK: "Bank",
  LIABILITY: "Liability",
  RE: "Retained Earnings",
  INCOME: "Income",
  EXPENSE: "Expense",
};

const INVALID_ACCOUNT_TYPE_MSG = `Account type must be one of: ${Object.values(
  ACCOUNT_TYPE_LABELS,
).join(", ")}.`;

const isString = (value) => typeof value === "string";
const isMissing = (value) => value === undefined || value === null;

const isValidAccountType = (accountType) =>
  isString(accountType) && Object.hasOwn(ACCOUNT_TYPES, accountType);

const accountTypeLabel = (accountType) =>
  ACCOUNT_TYPE_LABELS[accountType] || accountType;

const accountNumberRangeMessage = (accountType) => {
  const { prefix } = ACCOUNT_TYPES[accountType];
  return `${accountTypeLabel(accountType)} account numbers must be 4 digits between ${prefix}000 and ${prefix}999.`;
};

// Manual entry rule: exactly 4 digits and starting with the type prefix.
const isValidManualAccountNumber = (accountType, accountNumber) =>
  /^\d{4}$/.test(accountNumber) &&
  validateAccountNumber(accountType, accountNumber);

const validateAccountNameField = (accountName, errors) => {
  if (isMissing(accountName) || (isString(accountName) && !accountName.trim())) {
    errors.push({ field: "accountName", message: "Account name is required." });
  } else if (!isString(accountName)) {
    errors.push({ field: "accountName", message: "Account name must be text." });
  }
};

const validateDescriptionField = (description, errors) => {
  if (!isMissing(description) && !isString(description)) {
    errors.push({ field: "description", message: "Description must be text." });
  }
};

// Trims, drops blank names and dedupes case-insensitively (first casing wins).
const normalizeSubAccountNames = (subAccounts, errors) => {
  if (isMissing(subAccounts)) return [];

  if (!Array.isArray(subAccounts)) {
    errors.push({
      field: "subAccounts",
      message: "Sub-accounts must be a list of names.",
    });
    return [];
  }

  if (subAccounts.some((name) => !isString(name))) {
    errors.push({
      field: "subAccounts",
      message: "Sub-account name must be text.",
    });
    return [];
  }

  const seen = new Set();
  const names = [];

  subAccounts.forEach((raw) => {
    const name = raw.trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) return;
    seen.add(key);
    names.push(name);
  });

  return names;
};

const validateCreateAccountPayload = (body = {}) => {
  const errors = [];
  const { accountName, accountType, accountNumber, autoGenerate, description } =
    body;

  validateAccountNameField(accountName, errors);

  const typeIsValid = isValidAccountType(accountType);

  if (isMissing(accountType) || accountType === "") {
    errors.push({ field: "accountType", message: "Account type is required." });
  } else if (!typeIsValid) {
    errors.push({ field: "accountType", message: INVALID_ACCOUNT_TYPE_MSG });
  }

  const manualNumber = isMissing(accountNumber)
    ? ""
    : String(accountNumber).trim();

  if (!autoGenerate) {
    if (!manualNumber) {
      errors.push({
        field: "accountNumber",
        message: "Account number is required when auto-generate is off.",
      });
    } else if (
      typeIsValid &&
      !isValidManualAccountNumber(accountType, manualNumber)
    ) {
      errors.push({
        field: "accountNumber",
        message: accountNumberRangeMessage(accountType),
      });
    }
  }

  validateDescriptionField(description, errors);

  const subAccountNames = normalizeSubAccountNames(body.subAccounts, errors);

  return { errors, manualNumber, subAccountNames };
};

const validateUpdateAccountPayload = (body = {}, account) => {
  const errors = [];

  if (body.accountType && body.accountType !== account.accountType) {
    errors.push({
      field: "accountType",
      message: "Account type can't be changed after the account is created.",
    });
  }

  if (
    body.accountNumber &&
    String(body.accountNumber).trim() !== account.accountNumber
  ) {
    errors.push({
      field: "accountNumber",
      message: "Account number can't be changed after the account is created.",
    });
  }

  validateAccountNameField(body.accountName, errors);
  validateDescriptionField(body.description, errors);

  const subAccountNames = normalizeSubAccountNames(body.subAccounts, errors);

  return { errors, subAccountNames };
};

const validationSummaryMessage = (errors) =>
  errors.length === 1 ? errors[0].message : "Please fix the highlighted fields.";

const accountNumberConflictMessage = (accountNumber, holder) =>
  holder.isActive
    ? `Account number ${accountNumber} is already used by '${holder.accountName}'.`
    : `Account number ${accountNumber} is already used by the archived account '${holder.accountName}'. Archived account numbers can't be reused.`;

const accountNameConflictMessage = (holder) =>
  `An account named '${holder.accountName}' already exists (account ${holder.accountNumber}).`;

// Mongoose ValidationError / CastError -> field errors on payload keys.
// Returns null when the error isn't about a client-supplied field.
const MONGOOSE_FIELD_MESSAGES = {
  accountName: "Account name must be text.",
  accountType: INVALID_ACCOUNT_TYPE_MSG,
  accountNumber: "Account number is invalid.",
  description: "Description must be text.",
  autoApplyPrepayment: "Auto-apply prepayment must be true or false.",
  brokerageIncome: "Brokerage income must be true or false.",
};

const mapMongooseFieldErrors = (err) => {
  if (err?.name === "ValidationError") {
    const paths = Object.keys(err.errors || {});
    if (!paths.length || !paths.every((p) => MONGOOSE_FIELD_MESSAGES[p])) {
      return null;
    }
    return paths.map((field) => ({
      field,
      message: MONGOOSE_FIELD_MESSAGES[field],
    }));
  }

  if (err?.name === "CastError" && err.path === "_id") {
    return [{ field: "id", message: "Invalid account id." }];
  }

  return null;
};

module.exports = {
  validateAccountNumber,
  accountTypeLabel,
  accountNumberRangeMessage,
  validateCreateAccountPayload,
  validateUpdateAccountPayload,
  validationSummaryMessage,
  accountNumberConflictMessage,
  accountNameConflictMessage,
  mapMongooseFieldErrors,
};
