const User = require("../models/User");
const WorkOrder = require("../models/WorkOrder");
const ServiceAgreement = require("../models/ServiceAgreement");
const Building = require("../models/Building");
const Company = require("../models/ContactCards/Company");
const { VENDOR_CHAT_STAFF_ROLES } = require("../constants/roles");
const {
  findWorkOrderInScope,
  findServiceAgreementInScope,
} = require("./repairScope");
const { findCompanyInScope } = require("./contactCardScope");

/**
 * RC side of a vendor chat: the ACTIVE users with a VENDOR_CHAT_STAFF_ROLES
 * role who can see the WO / SA (or, for a general chat, the vendor's
 * company) under the existing team scope — never another office.
 */

// Everyone whose team can contain one of the anchor users (a superset of the
// scope rule in resolveTeamUserIds: self, their Office Admin, siblings)
const candidates = async (anchorIds) => {
  const anchors = anchorIds.filter(Boolean);
  if (!anchors.length) return [];
  const creators = await User.distinct("createdBy", { _id: { $in: anchors } });
  const keys = [...anchors, ...creators.filter(Boolean)];
  return User.find({
    role: { $in: VENDOR_CHAT_STAFF_ROLES },
    isActive: { $ne: false }, // a missing field is the schema default (true)
    $or: [{ _id: { $in: keys } }, { createdBy: { $in: keys } }],
  })
    .select("_id role")
    .lean();
};

// Keep only those the existing scope helper lets see the record
const inScope = async (users, canSee) => {
  const ok = await Promise.all(users.map((user) => canSee({ user })));
  return users.filter((_, i) => ok[i]).map((u) => u._id);
};

/** Staff user ids for a vendor chat ([] when nobody is in scope) */
const findVendorChatStaffIds = async ({
  workOrderId,
  serviceAgreementId,
  companyId,
}) => {
  if (serviceAgreementId) {
    const sa = await ServiceAgreement.findById(serviceAgreementId)
      .select("createdBy")
      .lean();
    if (!sa) return [];
    return inScope(await candidates([sa.createdBy]), (req) =>
      findServiceAgreementInScope(req, serviceAgreementId, "_id"),
    );
  }

  if (workOrderId) {
    const wo = await WorkOrder.findById(workOrderId)
      .select("createdBy assignedTo source building")
      .lean();
    if (!wo) return [];
    const building =
      wo.source === "owner" && wo.building
        ? await Building.findById(wo.building).select("createdBy").lean()
        : null;
    return inScope(
      await candidates([wo.createdBy, wo.assignedTo, building?.createdBy]),
      (req) => findWorkOrderInScope(req, workOrderId, "_id"),
    );
  }

  if (!companyId) return [];
  const company = await Company.findById(companyId).select("createdBy").lean();
  if (!company) return [];
  return inScope(await candidates([company.createdBy]), (req) =>
    findCompanyInScope(req, companyId),
  );
};

module.exports = { findVendorChatStaffIds };
