const Company = require("../models/ContactCards/Company");
const ServiceAgreement = require("../models/ServiceAgreement");
const User = require("../models/User");
const WorkOrder = require("../models/WorkOrder");
const {
  notifyVendorAssigned,
  notifyVendorAssignedSA,
} = require("./vendorAssignmentNotifier");

// A vendor who becomes active in a company joins every WO / SA assigned to
// that company that is still awaiting acceptance, and gets the usual
// Accept/Decline notification for it.

const MAX_PER_RUN = 500;

// Assigned to the company and still waiting: nobody accepted, not declined, open
const pendingFilter = (companyId, userId) => ({
  assignmentType: "company",
  assignedCompany: companyId,
  vendor: null,
  vendorResponse: "pending",
  status: "open",
  "vendorResponses.user": { $ne: userId }, // one entry per user, ever → idempotent
});

const joinPending = async (Model, numberField, notify, companyId, userId) => {
  const ids = await Model.find(pendingFilter(companyId, userId))
    .select("_id")
    .sort({ createdAt: 1 })
    .limit(MAX_PER_RUN)
    .lean();

  let added = 0;
  for (const { _id } of ids) {
    // Atomic: the rule is re-checked in the filter; only the winning call notifies
    const doc = await Model.findOneAndUpdate(
      { _id, ...pendingFilter(companyId, userId) },
      { $push: { vendorResponses: { user: userId, response: "pending" } } },
      { new: true, timestamps: false, projection: `_id ${numberField}` },
    );
    if (!doc) continue;
    added += 1;
    await notify(doc, [userId]).catch((e) =>
      console.error("[vendorCatchUp] notify failed:", e?.name, String(_id)),
    );
  }
  return added;
};

async function catchUpVendorAssignments(userIds) {
  const ids = [].concat(userIds || []).filter(Boolean);
  if (!ids.length) return;

  const vendors = await User.find({
    _id: { $in: ids },
    role: "Vendor",
    isActive: true,
    company: { $ne: null },
  })
    .select("_id company")
    .lean();
  if (!vendors.length) return;

  const activeCompanyIds = await Company.find({
    _id: { $in: vendors.map((v) => v.company) },
    isActive: true,
  }).distinct("_id");
  const active = new Set(activeCompanyIds.map(String));

  for (const v of vendors) {
    if (!active.has(String(v.company))) continue;
    const wo = await joinPending(
      WorkOrder,
      "workOrderNumber",
      notifyVendorAssigned,
      v.company,
      v._id,
    );
    const sa = await joinPending(
      ServiceAgreement,
      "serviceAgreementNumber",
      notifyVendorAssignedSA,
      v.company,
      v._id,
    );
    if (wo || sa) {
      console.log(`[vendorCatchUp] user ${v._id}: ${wo} WO, ${sa} SA`);
    }
  }
}

// Fire-and-forget for request handlers: never throws, never blocks the response
const catchUpVendorAssignmentsSafe = (userIds) => {
  catchUpVendorAssignments(userIds).catch((e) =>
    console.error("[vendorCatchUp] failed:", e?.name),
  );
};

module.exports = { catchUpVendorAssignments, catchUpVendorAssignmentsSafe };
