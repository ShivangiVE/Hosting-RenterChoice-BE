// Shared access rule for the live audit feed (GET /api/audits and the
// join_audit socket event). Same role list as the building detail routes,
// same team scope as getBuildingOwners: Admin unscoped, everyone else must
// own the record through resolveTeamUserIds (createdBy).
const mongoose = require("mongoose");
const Building = require("../../models/Building");
const Portfolio = require("../../models/Portfolio");
const resolveTeamUserIds = require("../../utils/resolveTeamUserIds");
const { ALLOWED_INTERNAL_ROLES } = require("../../constants/roles");

const LIVE_AUDIT_ENTITY_TYPES = ["building", "portfolio"];

const ENTITY_MODELS = {
  building: Building,
  portfolio: Portfolio,
};

// Canonical lowercase hex id, or null when invalid
const toObjectIdString = (id) => {
  if (typeof id !== "string" || !/^[a-fA-F0-9]{24}$/.test(id)) return null;
  return id.toLowerCase();
};

const auditRoomName = (entityType, entityId) => `${entityType}:${entityId}`;

const hasAuditRole = (user) =>
  Boolean(user && ALLOWED_INTERNAL_ROLES.includes(user.role));

// true when `user` may see the audit feed of this building / portfolio
const canAccessAuditEntity = async (user, entityType, entityId) => {
  if (!hasAuditRole(user)) return false;

  const Model = ENTITY_MODELS[entityType];
  if (!Model || !mongoose.isValidObjectId(entityId)) return false;

  const allowedUserIds = await resolveTeamUserIds(user);
  const filter = { _id: entityId };
  if (allowedUserIds !== null) filter.createdBy = { $in: allowedUserIds };

  return Boolean(await Model.exists(filter));
};

module.exports = {
  LIVE_AUDIT_ENTITY_TYPES,
  toObjectIdString,
  auditRoomName,
  hasAuditRole,
  canAccessAuditEntity,
};
