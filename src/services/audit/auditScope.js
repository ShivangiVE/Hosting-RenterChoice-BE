// Shared access rule for the live audit feed (GET /api/audits and the
// join_audit socket event). Same role list as the building detail routes
// (internal users only — vendors / owners / tenants never pass), and the
// same team scope as each entity's by-ID endpoints. Admin unscoped.
//
//   building / portfolio  → context feeds (rows of everything on that
//                           building / portfolio) — unchanged
//   record types          → one record's own rows ({ entityType, entityId })
const mongoose = require("mongoose");
const {
  isBuildingInScope,
  isPortfolioInScope,
} = require("../../utils/buildingScope");
const { canAccessRepairEntity } = require("../../utils/repairScope");
const {
  findTaskInScope,
  findTodoInScope,
} = require("../../utils/taskScope");
const { findCompanyInScope } = require("../../utils/contactCardScope");
const {
  ALLOWED_INTERNAL_ROLES,
  PAYMENT_INFO_REVIEWER_ROLES,
} = require("../../constants/roles");

// Scope helpers that take `req` get a minimal { user } stand-in
const asReq = (user) => ({ user });

const SCOPE_CHECKS = {
  // Context feeds (behaviour unchanged)
  building: isBuildingInScope,
  portfolio: isPortfolioInScope,
  // Record feeds
  work_order: (user, id) => canAccessRepairEntity(asReq(user), "workOrder", id),
  service_agreement: (user, id) =>
    canAccessRepairEntity(asReq(user), "serviceAgreement", id),
  inspection_request: (user, id) =>
    canAccessRepairEntity(asReq(user), "inspectionRequest", id),
  task: async (user, id) => Boolean(await findTaskInScope(asReq(user), id, "_id")),
  todo: async (user, id) => Boolean(await findTodoInScope(asReq(user), id, "_id")),
  // Company rows are mostly payment-info events → payment-info reviewers
  // only (Admin / OfficeAdmin / InternalTeam), and the company in scope
  company: async (user, id) =>
    PAYMENT_INFO_REVIEWER_ROLES.includes(user.role) &&
    Boolean(await findCompanyInScope(asReq(user), id)),
};

// Every type the feed / rooms accept
const LIVE_AUDIT_ENTITY_TYPES = Object.keys(SCOPE_CHECKS);

// Feeds of one record's own rows (filtered by { entityType, entityId })
const RECORD_AUDIT_ENTITY_TYPES = [
  "work_order",
  "service_agreement",
  "inspection_request",
  "task",
  "todo",
  "company",
];
const isRecordAuditType = (entityType) =>
  RECORD_AUDIT_ENTITY_TYPES.includes(entityType);

// Canonical lowercase hex id, or null when invalid
const toObjectIdString = (id) => {
  if (typeof id !== "string" || !/^[a-fA-F0-9]{24}$/.test(id)) return null;
  return id.toLowerCase();
};

const auditRoomName = (entityType, entityId) => `${entityType}:${entityId}`;

const hasAuditRole = (user) =>
  Boolean(user && ALLOWED_INTERNAL_ROLES.includes(user.role));

// true when `user` may see the audit feed of this entity
const canAccessAuditEntity = async (user, entityType, entityId) => {
  if (!hasAuditRole(user)) return false;

  const inScope = SCOPE_CHECKS[entityType];
  if (!inScope || !mongoose.isValidObjectId(entityId)) return false;

  return Boolean(await inScope(user, entityId));
};

module.exports = {
  LIVE_AUDIT_ENTITY_TYPES,
  RECORD_AUDIT_ENTITY_TYPES,
  isRecordAuditType,
  toObjectIdString,
  auditRoomName,
  hasAuditRole,
  canAccessAuditEntity,
};
