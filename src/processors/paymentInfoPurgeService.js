const { registerJob } = require("../jobs/registry");
const Company = require("../models/ContactCards/Company");
const PaymentInfoChangeRequest = require("../models/ContactCards/PaymentInfoChangeRequest");
const AuditService = require("../services/auditService");
const {
  resolveNotificationsForEntity,
} = require("../services/notificationService");
const { REQUESTED } = require("../services/paymentInfoRequestNotifier");

const PURGE_AFTER_HOURS = 72;

// Erased on purge. bankId/bankName are kept: not sensitive alone, and useful
// context when reading historical payments. Confirm with the client.
const SENSITIVE_PAYMENT_FIELDS = [
  "paymentInfo.epay.accountNumberEncrypted",
  "paymentInfo.epay.accountNumberLast4",
  "paymentInfo.epay.transit",
  "paymentInfo.epay.institutionNumber",
];

// Erased from every change request of a purged company. Kept for history:
// proposed.bankId/bankName/accountNumberLast4, previous.bankName/accountNumberLast4,
// billing name/address/email (same as the company purge), requestedBy/reviewedBy, timestamps.
const REQUEST_SENSITIVE_FIELDS = [
  "proposed.accountNumberEncrypted",
  "proposed.transit",
  "proposed.institutionNumber",
  "previous.transit",
];

const CANCEL_NOTE =
  "Company deactivated — banking details erased under the retention policy";

const COMPANY_FIELDS = "_id companyName companyAccountNumber deactivatedAt";

const toUnset = (fields) =>
  fields.reduce((acc, field) => {
    acc[field] = "";
    return acc;
  }, {});

// Deactivated continuously for 72+ hours
const eligibleFilter = (cutoff) => ({
  isActive: false,
  deactivatedAt: { $ne: null, $lte: cutoff },
});

async function purgeCompanyEpay(cutoff, now) {
  const due = await Company.find({
    ...eligibleFilter(cutoff),
    paymentInfoPurgedAt: null,
    // Only companies that actually hold banking details
    "paymentInfo.epay.bankId": { $exists: true },
  })
    .select(COMPANY_FIELDS)
    .lean();

  const $unset = toUnset(SENSITIVE_PAYMENT_FIELDS);
  const purged = [];

  for (const c of due) {
    const res = await Company.updateOne(
      { _id: c._id, ...eligibleFilter(cutoff), paymentInfoPurgedAt: null },
      { $unset, $set: { paymentInfoPurgedAt: now } },
    );
    if (res.modifiedCount) purged.push(c);
  }

  return purged;
}

async function purgeChangeRequests(cutoff, now) {
  const candidateIds = await PaymentInfoChangeRequest.distinct("company", {
    $or: [{ status: "pending" }, { bankingErasedAt: null }],
  });
  if (!candidateIds.length) return [];

  const companies = await Company.find({
    _id: { $in: candidateIds },
    ...eligibleFilter(cutoff),
  })
    .select(COMPANY_FIELDS)
    .lean();

  const $unset = toUnset(REQUEST_SENSITIVE_FIELDS);
  const results = [];

  for (const c of companies) {
    // One company's failure never stops the run; the next run retries it
    let closed = 0;
    try {
      // Re-check right before writing: skip a company reactivated mid-run
      const stillEligible = await Company.exists({
        _id: c._id,
        ...eligibleFilter(cutoff),
      });
      if (!stillEligible) continue;

      // 1) Close pending requests so they can't be approved (frees the unique index)
      const pending = await PaymentInfoChangeRequest.find({
        company: c._id,
        status: "pending",
      })
        .select("_id")
        .lean();

      if (pending.length) {
        const pendingIds = pending.map((p) => p._id);
        const res = await PaymentInfoChangeRequest.updateMany(
          { _id: { $in: pendingIds }, status: "pending" },
          {
            $set: {
              status: "cancelled",
              reviewedBy: null, // system job
              reviewedAt: now,
              reviewNotes: CANCEL_NOTE,
            },
          },
        );
        closed = res.modifiedCount;

        // Stop reviewer alerts/reminders (never fails the run)
        const settled = await Promise.allSettled(
          pendingIds.map((id) =>
            resolveNotificationsForEntity(id, [REQUESTED]),
          ),
        );
        settled.forEach((s) => {
          if (s.status === "rejected") {
            console.error("[payment-purge] resolve alerts failed:", s.reason);
          }
        });
      }

      // 2) Strip full banking fields from every request (any status)
      const scrub = await PaymentInfoChangeRequest.updateMany(
        { company: c._id, bankingErasedAt: null },
        { $unset, $set: { bankingErasedAt: now } },
      );

      if (closed || scrub.modifiedCount) {
        results.push({ company: c, closed, scrubbed: scrub.modifiedCount });
      }
    } catch (err) {
      console.error(
        `[payment-purge] request cleanup failed for company ${c._id}`,
      );
      // Pending requests already closed still get their audit entry
      if (closed) results.push({ company: c, closed, scrubbed: 0 });
    }
  }

  return results;
}

/**
 * Erases banking details for companies deactivated continuously for 72+ hours,
 * on the company and on its vendor payment-info change requests.
 * Reactivation clears deactivatedAt, so the company drops out of these queries
 * and its details survive. Safe to re-run: every write filters on its own
 * "not done yet" condition.
 */
async function purgeExpiredPaymentInfo() {
  const now = new Date();
  const cutoff = new Date(now.getTime() - PURGE_AFTER_HOURS * 60 * 60 * 1000);

  const purgedCompanies = await purgeCompanyEpay(cutoff, now);
  // Step B failing must not block the step A audit entries below
  const requestResults = await purgeChangeRequests(cutoff, now).catch(() => {
    console.error("[payment-purge] request cleanup step failed");
    return [];
  });

  // One audit entry per company per run
  const byCompany = new Map();
  for (const c of purgedCompanies) {
    byCompany.set(String(c._id), {
      company: c,
      epay: true,
      closed: 0,
      scrubbed: 0,
    });
  }
  for (const r of requestResults) {
    const key = String(r.company._id);
    const entry = byCompany.get(key) || {
      company: r.company,
      epay: false,
      closed: 0,
      scrubbed: 0,
    };
    entry.closed = r.closed;
    entry.scrubbed = r.scrubbed;
    byCompany.set(key, entry);
  }

  for (const { company: c, epay, closed, scrubbed } of byCompany.values()) {
    const parts = [];
    if (epay) parts.push("saved banking details erased");
    if (scrubbed)
      parts.push(`${scrubbed} payment-info change request(s) scrubbed`);
    if (closed) parts.push(`${closed} pending request(s) cancelled`);

    await AuditService.logActivity({
      module: "Company",
      action: "PURGE_PAYMENT_INFO",
      entityId: c._id,
      userId: null, // system job
      description:
        `Banking data purge for company ${c.companyName} ` +
        `(#${c.companyAccountNumber}): ${parts.join(", ")} — deactivated since ` +
        `${c.deactivatedAt.toISOString()}, ${PURGE_AFTER_HOURS}h retention elapsed`,
    }).catch((err) => console.error("[payment-purge] audit failed:", err));
  }

  return {
    purged: purgedCompanies.length,
    companies: purgedCompanies,
    requestsScrubbed: requestResults.reduce((n, r) => n + r.scrubbed, 0),
    requestsClosed: requestResults.reduce((n, r) => n + r.closed, 0),
  };
}

module.exports = { purgeExpiredPaymentInfo, PURGE_AFTER_HOURS };

registerJob({
  name: "purgeExpiredPaymentInfo",
  cronExpression: "0 * * * *", // hourly — the policy is "within 72 hours"
  task: purgeExpiredPaymentInfo,
});
