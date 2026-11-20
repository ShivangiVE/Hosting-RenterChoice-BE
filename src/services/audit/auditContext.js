// Resolves which building / portfolio an audit row belongs to, from the
// row's (entityType, entityId) at the moment it is written.
//
//   building  → buildingId = parentBuilding ?? itself, portfolioId = its portfolio
//               (so unit rows land on the parent building)
//   portfolio → portfolioId = itself
//   anything else → no context
const mongoose = require("mongoose");
const Building = require("../../models/Building");

const EMPTY = Object.freeze({ buildingId: null, portfolioId: null });

const resolveAuditContext = async (entityType, entityId) => {
  if (!entityId || !mongoose.isValidObjectId(entityId)) return EMPTY;

  const type = String(entityType || "").toLowerCase();

  if (type === "building") {
    const building = await Building.findById(entityId)
      .select("parentBuilding portfolio")
      .lean();
    if (!building) return EMPTY;

    return {
      buildingId: building.parentBuilding || building._id,
      portfolioId: building.portfolio || null,
    };
  }

  if (type === "portfolio") {
    return { buildingId: null, portfolioId: entityId };
  }

  return EMPTY;
};

module.exports = { resolveAuditContext };
