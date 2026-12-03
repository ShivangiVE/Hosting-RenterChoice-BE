const mongoose = require("mongoose");
const Building = require("../models/Building");
const WorkOrder = require("../models/WorkOrder");
const ServiceAgreement = require("../models/ServiceAgreement");
const InspectionRequest = require("../models/InspectionRequest");
// Shared team ids + building rule (re-exported below for 2.4c callers)
const {
  getTeamIds,
  isBuildingInScope,
  isPortfolioInScope,
} = require("./buildingScope");
const {
  vendorCanAccessWorkOrder,
  vendorCanAccessServiceAgreement,
} = require("./vendorGuards");
const { sendError } = require("./response");
const { findContactInScope } = require("./contactCardScope");

/**
 * Record-level team scope for Work Orders, Service Agreements and Inspection
 * Requests (internal users). Same rules as the list endpoints:
 *   WO → getWorkOrders, SA → getServiceAgreements, IR → getInspectionRequests.
 * Admin → null (unscoped).
 */

/** WO: created by / assigned to team, or an owner request on a team building */
const getWorkOrderScope = async (user) => {
  const teamIds = await getTeamIds(user);
  if (teamIds === null) return null;

  const teamBuildingIds = await Building.find({
    createdBy: { $in: teamIds },
  }).distinct("_id");

  return {
    $or: [
      { createdBy: { $in: teamIds } },
      { assignedTo: { $in: teamIds } },
      { source: "owner", building: { $in: teamBuildingIds } },
    ],
  };
};

/** SA: created by team (SAs have no assignedTo) */
const getServiceAgreementScope = async (user) => {
  const teamIds = await getTeamIds(user);
  if (teamIds === null) return null;
  return { createdBy: { $in: teamIds } };
};

/** IR: created by / assigned to team; InspectionClerk → only their own */
const getInspectionScope = async (user) => {
  if (user.role === "InspectionClerk") return { assignedTo: user._id };
  const teamIds = await getTeamIds(user);
  if (teamIds === null) return null;
  return {
    $or: [
      { createdBy: { $in: teamIds } },
      { assignedTo: { $in: teamIds } },
    ],
  };
};

/** Combine a filter with a scope without clobbering $or (null scope = unchanged) */
const withScope = (filter, scope) =>
  scope ? { $and: [filter, scope] } : filter;

const findOneSelect = (Model, filter, select) => {
  const query = Model.findOne(filter);
  if (select) query.select(select);
  return query;
};

/**
 * Work order in the caller's scope, or null (invalid id / missing / out of scope).
 * The owner-request branch is checked lazily, only when the direct team
 * check fails, so the common case costs one query.
 */
const findWorkOrderInScope = async (req, id, select) => {
  if (!mongoose.isValidObjectId(id)) return null;

  const teamIds = await getTeamIds(req.user);
  if (teamIds === null) return findOneSelect(WorkOrder, { _id: id }, select);

  const direct = await findOneSelect(
    WorkOrder,
    {
      _id: id,
      $or: [{ createdBy: { $in: teamIds } }, { assignedTo: { $in: teamIds } }],
    },
    select,
  );
  if (direct) return direct;

  // Owner request on a building created by the team
  const ownerRequest = await WorkOrder.findOne({ _id: id, source: "owner" })
    .select("building")
    .lean();
  if (!ownerRequest?.building) return null;

  const onTeamBuilding = await Building.exists({
    _id: ownerRequest.building,
    createdBy: { $in: teamIds },
  });
  return onTeamBuilding ? findOneSelect(WorkOrder, { _id: id }, select) : null;
};

const findServiceAgreementInScope = async (req, id, select) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const scope = await getServiceAgreementScope(req.user);
  return findOneSelect(ServiceAgreement, { _id: id, ...(scope || {}) }, select);
};

const findInspectionInScope = async (req, id, select) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const scope = await getInspectionScope(req.user);
  return findOneSelect(
    InspectionRequest,
    withScope({ _id: id }, scope),
    select,
  );
};

// ── Notes / documents / timeline attached to a WO / SA / IR ─────────────────
const REPAIR_SOURCE_TYPES = ["workOrder", "serviceAgreement", "inspectionRequest"];

const REPAIR_ENTITY = {
  workOrder: {
    model: WorkOrder,
    find: findWorkOrderInScope,
    vendorCan: vendorCanAccessWorkOrder,
    label: "Work order",
  },
  serviceAgreement: {
    model: ServiceAgreement,
    find: findServiceAgreementInScope,
    vendorCan: vendorCanAccessServiceAgreement,
    label: "Service agreement",
  },
  inspectionRequest: {
    model: InspectionRequest,
    find: findInspectionInScope,
    vendorCan: null, // vendors never see inspection requests
    label: "Inspection request",
  },
};

/** "Work order" / "Service agreement" / "Inspection request" */
const repairEntityLabel = (sourceType) => REPAIR_ENTITY[sourceType]?.label;

/**
 * May this caller reach the WO / SA / IR?
 * Internal: team scope (Admin unscoped). Vendor: the vendor rule of the
 * entity's GET-by-id endpoint. Invalid id / missing → false.
 */
const canAccessRepairEntity = async (req, sourceType, id) => {
  const entity = REPAIR_ENTITY[sourceType];
  if (!entity || !mongoose.isValidObjectId(id)) return false;

  if (req.user.role === "Vendor") {
    if (!entity.vendorCan) return false;
    const doc = await entity.model
      .findById(id)
      .select("vendor vendorResponses assignedCompany")
      .lean();
    return entity.vendorCan(doc, req.user);
  }

  return Boolean(await entity.find(req, id, "_id"));
};

/**
 * Handler guard for a WO / SA / IR parent: invalid id → 400
 * "Invalid <entity> id", no access → 404 "<Entity> not found".
 * Sends the error and returns false.
 */
const ensureRepairEntityAccess = async (req, res, sourceType, id) => {
  const label = repairEntityLabel(sourceType);
  if (!mongoose.isValidObjectId(id)) {
    sendError(res, `Invalid ${label.toLowerCase()} id`, 400);
    return false;
  }
  if (!(await canAccessRepairEntity(req, sourceType, id))) {
    sendError(res, `${label} not found`, 404);
    return false;
  }
  return true;
};

const idOf = (v) => (v && v._id ? v._id : v);

/** The WO / SA / IR a note or document belongs to, or null */
const getRepairParent = (item) => {
  if (REPAIR_SOURCE_TYPES.includes(item.sourceType) && item.sourceId) {
    return { sourceType: item.sourceType, id: idOf(item.sourceId) };
  }
  if (item.workOrder) return { sourceType: "workOrder", id: idOf(item.workOrder) };
  return null;
};

/**
 * Internal users: a note / document linked to a WO / SA / IR needs that
 * parent in scope; one linked to a contact needs the contact in scope;
 * otherwise its building / portfolio (if any) must be in scope.
 * Unlinked items (or only task / todo / company) are unchanged.
 */
const canAccessLinkedRecord = async (req, item) => {
  const parent = getRepairParent(item);
  if (parent) return canAccessRepairEntity(req, parent.sourceType, parent.id);

  if (item.sourceType === "contact" && item.sourceId) {
    return Boolean(await findContactInScope(req, idOf(item.sourceId)));
  }

  if (item.building && !(await isBuildingInScope(req.user, idOf(item.building)))) {
    return false;
  }
  if (
    item.portfolio &&
    !(await isPortfolioInScope(req.user, idOf(item.portfolio)))
  ) {
    return false;
  }
  return true;
};

module.exports = {
  REPAIR_SOURCE_TYPES,
  repairEntityLabel,
  canAccessRepairEntity,
  ensureRepairEntityAccess,
  canAccessLinkedRecord,
  getRepairParent,
  isBuildingInScope,
  getWorkOrderScope,
  getServiceAgreementScope,
  getInspectionScope,
  withScope,
  findWorkOrderInScope,
  findServiceAgreementInScope,
  findInspectionInScope,
};
