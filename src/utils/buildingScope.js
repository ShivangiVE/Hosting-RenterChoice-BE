const mongoose = require("mongoose");
const Building = require("../models/Building");
const Portfolio = require("../models/Portfolio");
const InspectionRequest = require("../models/InspectionRequest");
const resolveTeamUserIds = require("./resolveTeamUserIds");
const { sendError } = require("./response");

/**
 * Record-level team scope for Buildings, Units and Portfolios (internal users).
 * Admin → unscoped.
 */

/** Team user ids, or null for Admin. Falls back to the user themselves. */
const getTeamIds = async (user) => {
  const ids = await resolveTeamUserIds(user);
  if (ids === null) return null;
  return ids.length ? ids : [user._id];
};

const inTeam = (teamIds, id) =>
  Boolean(id) && teamIds.some((t) => String(t) === String(id));

/**
 * Portfolio created by the team (same rule as getAllPortfolios).
 * `allowClerkAssigned`: an InspectionClerk may also reach a portfolio that has
 * an inspection request assigned to them on one of its buildings / units.
 */
const isPortfolioInScope = async (
  user,
  portfolioId,
  { allowClerkAssigned = false } = {},
) => {
  if (user.role === "Admin") return true;
  if (!mongoose.isValidObjectId(portfolioId)) return false;

  const teamIds = await getTeamIds(user);
  if (teamIds === null) return true;

  if (
    await Portfolio.exists({ _id: portfolioId, createdBy: { $in: teamIds } })
  ) {
    return true;
  }

  if (allowClerkAssigned && user.role === "InspectionClerk") {
    const buildingIds = await Building.find({ portfolio: portfolioId }).distinct(
      "_id",
    );
    if (!buildingIds.length) return false;
    return Boolean(
      await InspectionRequest.exists({
        building: { $in: buildingIds },
        assignedTo: user._id,
      }),
    );
  }

  return false;
};

/** Bulk filter: Admin → null (unscoped), else portfolios created by the team */
const getPortfolioScopeFilter = async (user) => {
  const teamIds = await getTeamIds(user);
  return teamIds === null ? null : { createdBy: { $in: teamIds } };
};

/** Created by the team, or on a portfolio created by the team */
const passesTeamRule = async (teamIds, building) => {
  if (inTeam(teamIds, building.createdBy)) return true;
  if (!building.portfolio) return false;
  return Boolean(
    await Portfolio.exists({
      _id: building.portfolio,
      createdBy: { $in: teamIds },
    }),
  );
};

/**
 * Building / unit in the caller's team scope:
 *   createdBy ∈ team, OR its portfolio was created by the team,
 *   OR (unit) its parent building passes the same two checks.
 * `allowClerkAssigned`: an InspectionClerk may also reach a building that has
 * an inspection request assigned to them.
 * Admin → true; invalid id / missing → false.
 */
const isBuildingInScope = async (
  user,
  buildingId,
  { allowClerkAssigned = false } = {},
) => {
  if (user.role === "Admin") return true;
  if (!mongoose.isValidObjectId(buildingId)) return false;

  const teamIds = await getTeamIds(user);
  if (teamIds === null) return true;

  const building = await Building.findById(buildingId)
    .select("createdBy portfolio parentBuilding")
    .lean();
  if (!building) return false;

  if (await passesTeamRule(teamIds, building)) return true;

  if (building.parentBuilding) {
    const parent = await Building.findById(building.parentBuilding)
      .select("createdBy portfolio")
      .lean();
    if (parent && (await passesTeamRule(teamIds, parent))) return true;
  }

  if (allowClerkAssigned && user.role === "InspectionClerk") {
    return Boolean(
      await InspectionRequest.exists({
        building: buildingId,
        assignedTo: user._id,
      }),
    );
  }

  return false;
};

/**
 * Handler guard: invalid id → 400 "Invalid building id", out of scope →
 * 404 "Building not found". Sends the error and returns false.
 */
const ensureBuildingInScope = async (req, res, buildingId, options) => {
  if (!mongoose.isValidObjectId(buildingId)) {
    sendError(res, "Invalid building id", 400);
    return false;
  }
  if (!(await isBuildingInScope(req.user, buildingId, options))) {
    sendError(res, "Building not found", 404);
    return false;
  }
  return true;
};

/**
 * Handler guard: invalid id → 400 "Invalid portfolio id", out of scope →
 * 404 "Portfolio not found". Sends the error and returns false.
 */
const ensurePortfolioInScope = async (req, res, portfolioId, options) => {
  if (!mongoose.isValidObjectId(portfolioId)) {
    sendError(res, "Invalid portfolio id", 400);
    return false;
  }
  if (!(await isPortfolioInScope(req.user, portfolioId, options))) {
    sendError(res, "Portfolio not found", 404);
    return false;
  }
  return true;
};

module.exports = {
  getTeamIds,
  isPortfolioInScope,
  getPortfolioScopeFilter,
  ensurePortfolioInScope,
  isBuildingInScope,
  ensureBuildingInScope,
};
