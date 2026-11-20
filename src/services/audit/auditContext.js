// Resolves which building / portfolio an audit row belongs to.
//
// Hints first (ids the caller already had in memory — no lookup when both
// are given):
//   buildingId + portfolioId → used as-is
//   buildingId only          → building path (unit → parent, + its portfolio)
//   portfolioId only         → used as-is
// Otherwise from (entityType, entityId) at the moment it is written:
//   building  → buildingId = parentBuilding ?? itself, portfolioId = its portfolio
//               (so unit rows land on the parent building)
//   portfolio → portfolioId = itself
//   work_order / service_agreement / inspection_request → its building → building path
//   note / document → its building → building path, else its portfolio
//   anything else → no context
//
// Always runs detached (never inside a request). Batched: one $in query per
// model + one for buildings, however many rows.
const mongoose = require("mongoose");
const Building = require("../../models/Building");
const WorkOrder = require("../../models/WorkOrder");
const ServiceAgreement = require("../../models/ServiceAgreement");
const InspectionRequest = require("../../models/InspectionRequest");
const Note = require("../../models/Notes&Documents/Note");
const Document = require("../../models/Notes&Documents/Document");

const EMPTY = Object.freeze({ buildingId: null, portfolioId: null });

// Entity → model holding a `building` (and for note/document a `portfolio`)
const LINKED_MODELS = {
  work_order: WorkOrder,
  service_agreement: ServiceAgreement,
  inspection_request: InspectionRequest,
  note: Note,
  document: Document,
};

// Display label for a building doc: abbreviation, else address, else null
const buildingLabel = (b) => {
  if (!b) return null;
  const abbr = typeof b.buildingAbbreviation === "string" ? b.buildingAbbreviation.trim() : "";
  const addr = typeof b.formData?.address === "string" ? b.formData.address.trim() : "";
  return abbr || addr || null;
};

// Accepts an id, ObjectId or populated doc; returns a valid id or null
const toId = (value) => {
  const id = value && typeof value === "object" && value._id ? value._id : value;
  return id && mongoose.isValidObjectId(id) ? id : null;
};

/**
 * @param {Array<{ entityType, entityId, buildingId?, portfolioId? }>} items
 * @returns {Promise<Array<{ buildingId, portfolioId }>>} same order as items
 */
const resolveAuditContextBatch = async (items) => {
  const out = items.map(() => ({ ...EMPTY }));

  // index → { id, keepIfMissing } for the building pass
  const buildingLookups = new Map();
  // type → [{ index, id }] for linked-entity lookups
  const linkedLookups = {};

  items.forEach((item, i) => {
    const hintBuilding = toId(item?.buildingId);
    const hintPortfolio = toId(item?.portfolioId);

    if (hintBuilding && hintPortfolio) {
      out[i] = { buildingId: hintBuilding, portfolioId: hintPortfolio };
      return;
    }
    if (hintBuilding) {
      // Building may already be deleted → keep the hint
      buildingLookups.set(i, { id: hintBuilding, keepIfMissing: true });
      return;
    }
    if (hintPortfolio) {
      out[i] = { buildingId: null, portfolioId: hintPortfolio };
      return;
    }

    const entityId = toId(item?.entityId);
    if (!entityId) return;
    const type = String(item?.entityType || "").toLowerCase();

    if (type === "building") {
      buildingLookups.set(i, { id: entityId, keepIfMissing: false });
    } else if (type === "portfolio") {
      out[i] = { buildingId: null, portfolioId: entityId };
    } else if (LINKED_MODELS[type]) {
      (linkedLookups[type] ||= []).push({ index: i, id: entityId });
    }
  });

  // Linked entities → their building (or portfolio)
  for (const [type, lookups] of Object.entries(linkedLookups)) {
    const docs = await LINKED_MODELS[type]
      .find({ _id: { $in: lookups.map((l) => l.id) } })
      .select("building portfolio")
      .lean();
    const byId = new Map(docs.map((d) => [String(d._id), d]));

    for (const { index, id } of lookups) {
      const doc = byId.get(String(id));
      if (!doc) continue;
      if (doc.building) {
        out[index] = { buildingId: null, portfolioId: doc.portfolio || null };
        buildingLookups.set(index, { id: doc.building, keepIfMissing: true });
      } else if (doc.portfolio) {
        out[index] = { buildingId: null, portfolioId: doc.portfolio };
      }
    }
  }

  // Building pass: unit → parent, + the building's portfolio
  if (buildingLookups.size) {
    const ids = [...new Set([...buildingLookups.values()].map((l) => String(l.id)))];
    const buildings = await Building.find({ _id: { $in: ids } })
      .select("parentBuilding portfolio buildingAbbreviation formData.address")
      .lean();
    const byId = new Map(buildings.map((b) => [String(b._id), b]));

    for (const [index, { id, keepIfMissing }] of buildingLookups) {
      const building = byId.get(String(id));
      if (building) {
        const finalId = building.parentBuilding || building._id;
        out[index] = {
          buildingId: finalId,
          portfolioId: building.portfolio || out[index].portfolioId || null,
          // Label only when the final (top-level) building doc is in this batch
          buildingLabel: buildingLabel(byId.get(String(finalId))),
        };
      } else if (keepIfMissing) {
        out[index] = { buildingId: id, portfolioId: out[index].portfolioId || null };
      } else {
        out[index] = { ...EMPTY };
      }
    }
  }

  return out;
};

const resolveAuditContext = async (entityType, entityId, hints = {}) => {
  const [ctx] = await resolveAuditContextBatch([
    {
      entityType,
      entityId,
      buildingId: hints.buildingId,
      portfolioId: hints.portfolioId,
    },
  ]);
  return ctx;
};

module.exports = { resolveAuditContext, resolveAuditContextBatch, toId, buildingLabel };
