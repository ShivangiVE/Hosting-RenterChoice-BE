const mongoose = require("mongoose");
const Company = require("../models/ContactCards/Company");
const User = require("../models/User");
const UserStatusLog = require("../models/UserStatusLog");
const AuditService = require("../services/auditService");
const endUserSessions = require("./endUserSessions");
const {
  catchUpVendorAssignmentsSafe,
} = require("../services/vendorAssignmentCatchUp");

// A company's vendors go off / come back with it. Same rules as the team
// cascade (teamController): only active vendors are switched off, marked with
// deactivatedVia = company id, and only those come back.

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

const inTransaction = async (fn) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
};

// One row per vendor, after commit. Never fails the request.
const logVendorStatus = (req, vendorIds, isActive) => {
  if (!vendorIds.length) return;
  UserStatusLog.insertMany(
    vendorIds.map((id) => ({
      targetUser: id,
      performedBy: req.user._id,
      performedByRole: req.user.role,
      action: isActive ? "activated" : "deactivated",
      previousStatus: !isActive,
      newStatus: isActive,
      reason: `Company ${isActive ? "activated" : "deactivated"}`,
      ipAddress: req.ip,
      userAgent: req.get("User-Agent"),
    })),
  ).catch((e) => console.error("Company status log failed:", e?.name));
};

/**
 * Deactivate companies and their active vendors, then end those vendors'
 * sessions. `scopeFilter` = the caller's company scope ({} for Admin).
 * Returns the Company.updateMany result (counts as before).
 */
const deactivateCompanies = async (req, companyIds, scopeFilter = {}) => {
  const filter = { _id: { $in: companyIds }, ...scopeFilter };

  const { result, companies } = await inTransaction(async (session) => {
    // Already inactive companies don't cascade again
    const active = await Company.find({ ...filter, isActive: { $ne: false } })
      .select("companyName companyAccountNumber")
      .session(session)
      .lean();

    const updated = await Company.updateMany(
      filter,
      { $set: { isActive: false, deactivatedAt: new Date() } },
      { session },
    );

    const vendors = active.length
      ? await User.find({
          company: { $in: active.map((c) => c._id) },
          role: "Vendor",
          isActive: { $ne: false },
        })
          .select("_id company")
          .session(session)
          .lean()
      : [];

    const done = [];
    for (const company of active) {
      const vendorIds = vendors
        .filter((v) => String(v.company) === String(company._id))
        .map((v) => v._id);
      if (vendorIds.length) {
        await User.updateMany(
          { _id: { $in: vendorIds } },
          { $set: { isActive: false, deactivatedVia: company._id } },
          { session },
        );
      }
      done.push({ company, vendorIds });
    }
    return { result: updated, companies: done };
  });

  // After commit: tokens, push, live sockets (never throws)
  const vendorIds = companies.flatMap((c) => c.vendorIds);
  await endUserSessions(vendorIds);
  logVendorStatus(req, vendorIds, false);

  companies.forEach(({ company, vendorIds: ids }) => {
    AuditService.logActivity({
      entityType: "company",
      entityId: company._id,
      action: "deactivated",
      actionDetails: `Deactivated company ${company.companyName} (#${company.companyAccountNumber}), ${plural(ids.length, "vendor")} deactivated`,
      performedBy: req.user._id,
      ipAddress: req.ip,
      userAgent: req.get("User-Agent"),
    }).catch((e) => console.error("Company audit failed:", e?.name));
  });

  return result;
};

/**
 * Reactivate one company and the vendors its deactivation switched off.
 * → { company, vendorCount }; company is null when it is already active.
 */
const reactivateCompanyWithVendors = async (req, companyId) => {
  const { company, vendorIds } = await inTransaction(async (session) => {
    // findOneAndUpdate → the syncDeactivatedAt hook clears deactivatedAt
    const updated = await Company.findOneAndUpdate(
      { _id: companyId, isActive: { $ne: true } },
      {
        $set: {
          isActive: true,
          lastUpdatedBy: req.user?._id,
          lastUpdatedAt: new Date(),
        },
      },
      { new: true, session },
    );
    if (!updated) return { company: null, vendorIds: [] };

    const vendors = await User.find({
      deactivatedVia: updated._id,
      company: updated._id,
      role: "Vendor",
    })
      .select("_id")
      .session(session)
      .lean();
    const ids = vendors.map((v) => v._id);

    if (ids.length) {
      await User.updateMany(
        { _id: { $in: ids } },
        { $set: { isActive: true, deactivatedVia: null } },
        { session },
      );
    }
    return { company: updated, vendorIds: ids };
  });

  logVendorStatus(req, vendorIds, true);
  // Returning vendors join the company's assignments still awaiting acceptance
  catchUpVendorAssignmentsSafe(vendorIds);
  return { company, vendorCount: vendorIds.length };
};

module.exports = { deactivateCompanies, reactivateCompanyWithVendors };
