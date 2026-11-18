const mongoose = require("mongoose");
const { ACCOUNT_TYPES } = require("../../constants/coaConstants");
const Account = require("../../models/Accounts/Account");
const SubAccount = require("../../models/Accounts/SubAccount");

const {
  generateCOAAccountNumber,
} = require("../../utils/coaAccountNumberGenerator");
const {
  validateAccountNumber,
  accountTypeLabel,
  accountNumberRangeMessage,
  validateCreateAccountPayload,
  validateUpdateAccountPayload,
  validationSummaryMessage,
  accountNumberConflictMessage,
  accountNameConflictMessage,
  mapMongooseFieldErrors,
} = require("../../utils/coaValidation");
const { toExactRegex, escapeRegex } = require("../../utils/stringUtils");
const Counter = require("../../utils/Counter");
const { sendError, sendSuccess } = require("../../utils/response");
const AuditService = require("../../services/auditService");

// =========================
// COA create/update error responses
// { status:false, message, code, errors:[{ field, message }] }
// =========================

const COA_SAVE_FAILED_MSG =
  "Something went wrong while saving the account. Please try again.";

const sendFieldErrors = (res, errors) =>
  sendError(res, validationSummaryMessage(errors), 400, {
    code: "VALIDATION_ERROR",
    errors,
  });

const sendConflict = (res, field, message) =>
  sendError(res, message, 409, {
    code: "DUPLICATE_RECORD",
    errors: [{ field, message }],
  });

const findAccountNumberHolder = (accountNumber) =>
  Account.findOne({ accountNumber })
    .select("accountName accountNumber isActive")
    .lean();

const findActiveAccountByName = (accountName, excludeId) =>
  Account.findOne({
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    isActive: true,
    accountName: toExactRegex(accountName, "i"),
  })
    .select("accountName accountNumber")
    .lean();

const handleCoaSaveError = async (req, res, err, action) => {
  if (err?.code === 11000 && err.keyPattern?.accountNumber) {
    const accountNumber = String(err.keyValue?.accountNumber ?? "");
    let holder = null;

    if (accountNumber) {
      holder = await findAccountNumberHolder(accountNumber).catch(() => null);
    }

    return sendConflict(
      res,
      "accountNumber",
      holder
        ? accountNumberConflictMessage(accountNumber, holder)
        : "This account number is already in use.",
    );
  }

  const fieldErrors = mapMongooseFieldErrors(err);
  if (fieldErrors) return sendFieldErrors(res, fieldErrors);

  console.error(`[COA] ${action} failed`, {
    userId: req.user?._id?.toString(),
    error: err,
  });

  return sendError(res, COA_SAVE_FAILED_MSG, 500, {
    code: "SERVER_ERROR",
    errors: [],
  });
};

exports.createAccount = async (req, res) => {
  try {
    const {
      accountName,
      accountType,
      autoGenerate,
      autoApplyPrepayment = false,
      brokerageIncome = false,
      description,
    } = req.body;

    // =========================
    // Validate payload up front
    // =========================

    const { errors, manualNumber, subAccountNames } =
      validateCreateAccountPayload(req.body);

    if (errors.length) {
      return sendFieldErrors(res, errors);
    }

    // =========================
    // Prevent Duplicate Account Name
    // =========================

    const accountNameExists = await findActiveAccountByName(accountName);

    if (accountNameExists) {
      return sendConflict(
        res,
        "accountName",
        accountNameConflictMessage(accountNameExists),
      );
    }

    let finalAccountNumber;

    if (autoGenerate) {
      try {
        finalAccountNumber = await generateCOAAccountNumber(accountType);
      } catch (genErr) {
        console.error("[COA] account number generation failed", {
          userId: req.user?._id?.toString(),
          error: genErr,
        });

        const message = `We couldn't generate an ${accountTypeLabel(accountType)} account number. Enter one manually or try again.`;

        return sendError(res, message, 500, {
          code: "ACCOUNT_NUMBER_GENERATION_FAILED",
          errors: [{ field: "accountNumber", message }],
        });
      }
    } else {
      finalAccountNumber = manualNumber;
    }

    if (!validateAccountNumber(accountType, finalAccountNumber)) {
      return sendFieldErrors(res, [
        {
          field: "accountNumber",
          message: accountNumberRangeMessage(accountType),
        },
      ]);
    }

    // Matches the unique index (active + archived accounts).
    const exists = await findAccountNumberHolder(String(finalAccountNumber));

    if (exists) {
      return sendConflict(
        res,
        "accountNumber",
        accountNumberConflictMessage(String(finalAccountNumber), exists),
      );
    }

    const account = await Account.create({
      accountName,
      accountType,
      accountNumber: String(finalAccountNumber),
      autoApplyPrepayment,
      brokerageIncome,
      description,
      createdBy: req.user._id,
    });

    if (!autoGenerate) {
      const config = ACCOUNT_TYPES[accountType];

      const manualNumber = Number(finalAccountNumber);

      const expectedSequence = manualNumber - config.startFrom;

      // Only ever raise the counter; $max avoids the duplicate _id upsert
      // that the old conditional filter caused.
      if (Number.isFinite(expectedSequence)) {
        await Counter.findOneAndUpdate(
          { _id: config.counterId },
          { $max: { sequence_value: expectedSequence } },
          { upsert: true },
        );
      }
    }

    if (subAccountNames.length) {
      await SubAccount.insertMany(
        subAccountNames.map((name) => ({
          account: account._id,
          name,
        })),
      );
    }

    const createdSubAccounts = await SubAccount.find({
      account: account._id,
    });

    return sendSuccess(res, "Account created", {
      account,
      subAccounts: createdSubAccounts,
    });
  } catch (err) {
    return handleCoaSaveError(req, res, err, "createAccount");
  }
};

exports.previewAccountNumber = async (req, res) => {
  try {
    const { accountType } = req.query;

    const config = ACCOUNT_TYPES[accountType];

    if (!config) {
      return sendError(res, "Invalid account type", 400);
    }

    const counter = await Counter.findById(config.counterId);

    const nextNumber = String(
      config.startFrom + ((counter?.sequence_value || 0) + 1),
    );

    return sendSuccess(res, "Preview generated", {
      accountNumber: nextNumber,
    });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

exports.updateAccount = async (req, res) => {
  try {
    const { id } = req.params;

    const {
      accountName,
      autoApplyPrepayment = false,
      brokerageIncome = false,
      description,
    } = req.body;

    if (!mongoose.isValidObjectId(id)) {
      return sendFieldErrors(res, [
        { field: "id", message: "Invalid account id." },
      ]);
    }

    const account = await Account.findById(id);

    if (!account) {
      return sendError(res, "Account not found", 404, {
        code: "NOT_FOUND",
        errors: [],
      });
    }

    // =========================
    // Validation
    // =========================

    const { errors, subAccountNames } = validateUpdateAccountPayload(
      req.body,
      account,
    );

    if (errors.length) {
      return sendFieldErrors(res, errors);
    }

    // =========================
    // Duplicate Name Check
    // =========================

    const existingAccount = await findActiveAccountByName(accountName, id);

    if (existingAccount) {
      return sendConflict(
        res,
        "accountName",
        accountNameConflictMessage(existingAccount),
      );
    }

    // =========================
    // Update Account
    // =========================

    account.accountName = accountName.trim();
    account.autoApplyPrepayment = autoApplyPrepayment;
    account.brokerageIncome = brokerageIncome;
    account.description = description?.trim() || "";
    account.updatedBy = req.user._id;

    await account.save();

    // =========================
    // Sync Sub Accounts
    // =========================

    const existingSubAccounts = await SubAccount.find({
      account: account._id,
    });

    const existingNames = existingSubAccounts.map((item) => ({
      originalName: item.name,
      normalizedName: item.name.trim().toLowerCase(),
    }));

    const incomingSubAccounts = subAccountNames;

    const incomingNames = incomingSubAccounts.map((item) => item.toLowerCase());

    // =========================
    // Soft Delete Removed Sub Accounts
    // =========================

    const removedNames = existingNames
      .filter((item) => !incomingNames.includes(item.normalizedName))
      .map((item) => item.originalName);

    if (removedNames.length) {
      await SubAccount.updateMany(
        {
          account: account._id,
          name: {
            $in: removedNames,
          },
          isActive: true,
        },
        {
          $set: {
            isActive: false,
            deletedAt: new Date(),
            deletedBy: req.user._id,
          },
        },
      );
    }

    // =========================
    // Reactivate Previously Deleted Sub Accounts
    // =========================

    const subAccountsToReactivate = existingSubAccounts
      .filter(
        (sub) =>
          !sub.isActive &&
          incomingNames.includes(sub.name.trim().toLowerCase()),
      )
      .map((sub) => sub._id);

    if (subAccountsToReactivate.length) {
      await SubAccount.updateMany(
        {
          _id: {
            $in: subAccountsToReactivate,
          },
        },
        {
          $set: {
            isActive: true,
            deletedAt: null,
            deletedBy: null,
          },
        },
      );
    }

    // =========================
    // Create New Sub Accounts
    // =========================

    const newNames = incomingSubAccounts.filter(
      (name) =>
        !existingSubAccounts.some(
          (sub) => sub.name.trim().toLowerCase() === name.trim().toLowerCase(),
        ),
    );

    if (newNames.length) {
      await SubAccount.insertMany(
        newNames.map((name) => ({
          account: account._id,
          name,
        })),
      );
    }

    const updatedSubAccounts = await SubAccount.find({
      account: account._id,
      isActive: true,
    });

    return sendSuccess(res, "Account updated successfully", {
      account,
      subAccounts: updatedSubAccounts,
    });
  } catch (err) {
    return handleCoaSaveError(req, res, err, "updateAccount");
  }
};

const ACCOUNT_STATUS_FILTERS = {
  active: { isActive: true },
  inactive: { isActive: false },
  all: {},
};

// Whole-number query param within [min, max]; anything else -> fallback.
const parseIntParam = (value, fallback, min, max) => {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    return fallback;
  }
  const n = Number(value.trim());
  return n >= min && n <= max ? n : fallback;
};

exports.getAccounts = async (req, res) => {
  try {
    const { search, accountType } = req.query;
    const page = parseIntParam(req.query.page, 1, 1, Number.MAX_SAFE_INTEGER);
    const limit = parseIntParam(req.query.limit, 10, 1, 100);
    const skip = (page - 1) * limit;

    // Default "active" keeps existing callers unchanged.
    const status = req.query.status ?? "active";

    if (
      typeof status !== "string" ||
      !Object.hasOwn(ACCOUNT_STATUS_FILTERS, status)
    ) {
      return sendFieldErrors(res, [
        {
          field: "status",
          message: "Status must be one of: active, inactive, all.",
        },
      ]);
    }

    const filter = { ...ACCOUNT_STATUS_FILTERS[status] };

    if (typeof search === "string" && search.trim()) {
      const searchTerm = escapeRegex(search.trim());

      filter.$or = [
        {
          accountName: {
            $regex: searchTerm,
            $options: "i",
          },
        },
        {
          accountNumber: {
            $regex: searchTerm,
            $options: "i",
          },
        },
      ];
    }

    if (accountType) {
      filter.accountType = accountType;
    }

    const total = await Account.countDocuments(filter);

    const accounts = await Account.find(filter)
      .populate("createdBy", "preferredName")
      .sort({
        accountNumber: 1,
      })
      .skip(Number(skip))
      .limit(Number(limit))
      .lean();

    const accountIds = accounts.map((account) => account._id);
    const subAccounts = await SubAccount.find({
      account: {
        $in: accountIds,
      },
      isActive: true,
    }).lean();

    const subAccountMap = {};

    subAccounts.forEach((subAccount) => {
      const accountId = subAccount.account.toString();

      if (!subAccountMap[accountId]) {
        subAccountMap[accountId] = [];
      }

      subAccountMap[accountId].push(subAccount.name);
    });

    const accountsWithSubAccounts = accounts.map((account) => ({
      ...account,

      subAccounts: subAccountMap[account._id.toString()] || [],
    }));

    return sendSuccess(res, "Accounts fetched", {
      accounts: accountsWithSubAccounts,
      total,
      page: Number(page),
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

exports.getAccountById = async (req, res) => {
  try {
    const { id } = req.params;

    const account = await Account.findOne({
      _id: id,
      isActive: true,
    });

    if (!account) {
      return sendError(res, "Account not found", 404);
    }

    const subAccounts = await SubAccount.find({
      account: id,
    });

    return sendSuccess(res, "Account fetched", {
      account,
      subAccounts,
    });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

exports.getAccountsDropdown = async (req, res) => {
  try {
    const accounts = await Account.find({
      isActive: true,
    })
      .select("_id accountNumber accountName")
      .sort({
        accountNumber: 1,
      });

    return sendSuccess(res, "Accounts dropdown", {
      accounts: accounts.map((account) => ({
        value: account._id,
        label: `${account.accountNumber} - ${account.accountName}`,
      })),
    });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

exports.archiveAccount = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return sendFieldErrors(res, [
        { field: "id", message: "Invalid account id." },
      ]);
    }

    const account = await Account.findById(req.params.id);

    if (!account) {
      return sendError(res, "Account not found", 404);
    }

    if (!account.isActive) {
      return sendError(res, "Account already archived", 400);
    }

    // One shared timestamp: activateAccount restores only the sub-accounts
    // whose deletedAt equals the account's deletedAt.
    const now = new Date();

    account.isActive = false;
    account.deletedAt = now;
    account.deletedBy = req.user._id;

    await account.save();

    // Only active sub-accounts; ones removed earlier keep their own deletedAt.
    const subResult = await SubAccount.updateMany(
      {
        account: account._id,
        isActive: true,
      },
      {
        $set: {
          isActive: false,
          deletedAt: now,
          deletedBy: req.user._id,
        },
      },
    );

    AuditService.logActivity({
      entityType: "account",
      entityId: account._id,
      action: "deactivated",
      actionDetails: `Chart of accounts account ${account.accountNumber} deactivated (${subResult.modifiedCount} sub-account(s) deactivated)`,
      changes: [{ field: "isActive", oldValue: true, newValue: false }],
      performedBy: req.user._id,
      ipAddress: req.ip,
      userAgent: req.get("User-Agent"),
    }).catch((e) => console.error("[COA] archive audit failed:", e?.message));

    return sendSuccess(res, "Account archived successfully");
  } catch (err) {
    return handleCoaSaveError(req, res, err, "archiveAccount");
  }
};

exports.activateAccount = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return sendFieldErrors(res, [
        { field: "id", message: "Invalid account id." },
      ]);
    }

    const account = await Account.findById(id)
      .select("accountName accountNumber isActive deletedAt")
      .lean();

    if (!account) {
      return sendError(res, "Account not found", 404, {
        code: "NOT_FOUND",
        errors: [],
      });
    }

    const sendAlreadyActive = () =>
      sendError(res, "This account is already active.", 400, {
        code: "ALREADY_ACTIVE",
        errors: [],
      });

    if (account.isActive) {
      return sendAlreadyActive();
    }

    // =========================
    // Block if an active account already uses this name
    // =========================

    const nameHolder = await findActiveAccountByName(account.accountName, id);

    if (nameHolder) {
      return sendConflict(
        res,
        "accountName",
        accountNameConflictMessage(nameHolder),
      );
    }

    // =========================
    // Atomic reactivate (only if still inactive)
    // =========================

    const reactivated = await Account.findOneAndUpdate(
      { _id: id, isActive: false },
      {
        $set: {
          isActive: true,
          deletedAt: null,
          deletedBy: null,
          updatedBy: req.user._id,
        },
      },
      { new: true },
    );

    if (!reactivated) {
      return sendAlreadyActive();
    }

    // =========================
    // Restore only sub-accounts archived together with the account
    // (same deletedAt). Older archives have no exact match -> none restored.
    // =========================

    let restoredCount = 0;

    if (account.deletedAt) {
      const subResult = await SubAccount.updateMany(
        {
          account: reactivated._id,
          isActive: false,
          deletedAt: account.deletedAt,
        },
        {
          $set: {
            isActive: true,
            deletedAt: null,
            deletedBy: null,
          },
        },
      );

      restoredCount = subResult.modifiedCount;
    }

    AuditService.logActivity({
      entityType: "account",
      entityId: reactivated._id,
      action: "reactivated",
      actionDetails: `Chart of accounts account ${reactivated.accountNumber} reactivated (${restoredCount} sub-account(s) restored)`,
      changes: [{ field: "isActive", oldValue: false, newValue: true }],
      performedBy: req.user._id,
      ipAddress: req.ip,
      userAgent: req.get("User-Agent"),
    }).catch((e) => console.error("[COA] activate audit failed:", e?.message));

    const subAccounts = await SubAccount.find({
      account: reactivated._id,
      isActive: true,
    });

    return sendSuccess(res, "Account reactivated successfully", {
      account: reactivated,
      subAccounts,
    });
  } catch (err) {
    return handleCoaSaveError(req, res, err, "activateAccount");
  }
};

exports.getSubAccounts = async (req, res) => {
  const { accountId } = req.params;

  const subAccounts = await SubAccount.find({
    account: accountId,
    isActive: true,
  });

  return sendSuccess(res, "Sub Accounts", { subAccounts });
};
