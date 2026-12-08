const mongoose = require("mongoose");
const Building = require("../../models/Building");
const FormTemplate = require("../../models/FormTemplate");
const Portfolio = require("../../models/Portfolio");
const User = require("../../models/User");
const Contact = require("../../models/ContactCards/Contact");
const WorkOrder = require("../../models/WorkOrder");
const ServiceAgreement = require("../../models/ServiceAgreement");
const InspectionRequestModel = require("../../models/InspectionRequest");
const WODynamicStatus = require("../../models/WODynamicStatus");
const AuditService = require("../../services/auditService");
const { diffFormDoc } = require("../../services/audit/diffFields");
const { generateAccountNumber } = require("../../utils/generateAccountNumber");
const {
  invalidateSessionsForOwnersWithNoActivePortfolio,
} = require("../../utils/portfolioAccess/invalidateOwnerSessions");
const resolveTeamUserIds = require("../../utils/resolveTeamUserIds");
const {
  notifyOwnersAttachedToPortfolio,
  sendOwnerInvite,
} = require("../../services/ownerInviteService");

// Fire-and-forget: an email problem must never fail a committed save
const notifyAttachedOwners = (portfolioId, ownerIds) => {
  if (!ownerIds?.length) return;
  notifyOwnersAttachedToPortfolio({ portfolioId, ownerIds }).catch((e) =>
    console.error("Owner attach notification failed:", e),
  );
};
const { sendSuccess, sendError } = require("../../utils/response");
const { escapeRegex } = require("../../utils/stringUtils");
const { buildOpenWorkOrderMatch } = require("../workOrder/workOrderQueryBuilder");
const {
  isBuildingInScope,
  isPortfolioInScope,
  ensureBuildingInScope,
  ensurePortfolioInScope,
  getPortfolioScopeFilter,
} = require("../../utils/buildingScope");
const { findInspectionInScope } = require("../../utils/repairScope");

const validateAgainstTemplate = (template, formData) => {
  const errors = [];

  template.fields.forEach((field) => {
    const val = formData[field.name];

    // required check
    const isEmpty = (v) =>
      v === undefined ||
      v === null ||
      (typeof v === "string" && v.trim() === "") ||
      (Array.isArray(v) && v.length === 0);

    if (field.required && isEmpty(val)) {
      errors.push(`"${field.label}" is required`);
      return;
    }

    // skip further checks if empty
    if (isEmpty(val)) return;

    switch (field.type) {
      case "number":
        if (isNaN(Number(val)))
          errors.push(`"${field.label}" must be a number`);
        break;
      case "email":
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(val)))
          errors.push(`"${field.label}" must be a valid email`);
        break;
      case "select":
      case "radio":
        if (!field.options.includes(val))
          errors.push(`"${field.label}" has an invalid selection`);
        break;
      case "checkbox":
        // If options present -> expect array of selected options
        if (field.options && field.options.length > 0) {
          if (!Array.isArray(val)) {
            errors.push(`"${field.label}" should be an array`);
          } else {
            const invalid = val.filter((v) => !field.options.includes(v));
            if (invalid.length)
              errors.push(`"${field.label}" contains invalid options`);
          }
        } else {
          // if no options, expect boolean
          if (typeof val !== "boolean")
            errors.push(`"${field.label}" must be true/false`);
        }
        break;
      // file handled client-side (upload to /api/uploads first) -> stored URL string
      default:
        break;
    }
  });

  return errors;
};

exports.validateAgainstTemplate = validateAgainstTemplate;

const ALLOWED_PORTFOLIO_STATUSES = ["Active", "Deactivated"];

async function findActivePortfolioOrError(portfolioId) {
  const portfolio = await Portfolio.findById(portfolioId).select("status");
  if (!portfolio) return { error: "Selected portfolio not found", status: 404 };
  if (portfolio.status === "Deactivated") {
    return {
      error:
        "Cannot attach a building to a deactivated portfolio. Reactivate the portfolio first.",
      status: 400,
    };
  }
  return { error: null };
}

// Portfolio assignment: must be in the caller's team scope (Admin unscoped,
// so Admin keeps findActivePortfolioOrError's exact behaviour)
async function findAssignablePortfolioOrError(user, portfolioId) {
  if (!(await isPortfolioInScope(user, portfolioId))) {
    return { error: "Portfolio not found", status: 404 };
  }
  return findActivePortfolioOrError(portfolioId);
}

// IR sent with an inspection/marketing form: must exist, be on this building
// and be in the caller's IR scope
// (unit-level IR → its unit's forms; building-level IR → unchanged)
async function isRequestForBuilding(req, requestId, buildingId) {
  const ir = await findInspectionInScope(req, requestId, "building unit");
  return Boolean(ir) && String(ir.unit || ir.building) === String(buildingId);
}

const normalizeBoolean = (val) => {
  if (typeof val === "boolean") return val;
  if (typeof val === "string")
    return ["yes", "true"].includes(val.trim().toLowerCase());
  return false;
};

// ── Building type (top-level buildings only; units keep today's rules) ──
const BUILDING_TYPES = ["single_family", "multi_family"];
const TYPE_MISMATCH = "Building type and multi-unit don't match";
// Core fields that don't apply to a type: never saved for it (stored values
// stay). Every other key, template answers included, passes through.
// pets / lawnSnow: single family only (dropped before checked; stored value kept)
const CORE_FIELDS_NOT_FOR_TYPE = { single_family: [], multi_family: ["isCondo", "pets", "lawnSnow"] };

const isBlankValue = (v) => v === undefined || v === null || v === "";
const contradictsType = (type, isMultiUnit) =>
  !isBlankValue(isMultiUnit) &&
  normalizeBoolean(isMultiUnit) !== (type === "multi_family");

const dropCoreFieldsNotForType = (type, data) =>
  (CORE_FIELDS_NOT_FOR_TYPE[type] || []).forEach((key) => delete data[key]);

/**
 * Edit of a top-level building → error message or null. isMultiUnit follows
 * the type only when the type changes, so a stored mismatch stays as it is on
 * an unrelated edit. Mutates `data` (isMultiUnit set, fields dropped).
 */
async function checkBuildingTypeOnUpdate(building, data) {
  const storedType = building.formData?.buildingType;
  // An empty type (older buildings) is not a change
  const typeChanged =
    !isBlankValue(data.buildingType) && data.buildingType !== storedType;
  if (typeChanged && !BUILDING_TYPES.includes(data.buildingType)) {
    return "Invalid building type";
  }
  const type = typeChanged ? data.buildingType : storedType;

  const multiChanged =
    !isBlankValue(data.isMultiUnit) &&
    normalizeBoolean(data.isMultiUnit) !== building.isMultiUnit;
  if (
    (typeChanged || multiChanged) &&
    BUILDING_TYPES.includes(type) &&
    contradictsType(type, data.isMultiUnit)
  ) {
    return TYPE_MISMATCH;
  }

  if (typeChanged) {
    const nextIsMultiUnit = type === "multi_family";
    if (
      !nextIsMultiUnit &&
      (await Building.exists({ parentBuilding: building._id }))
    ) {
      return "Remove or move this building's units first";
    }
    data.isMultiUnit = nextIsMultiUnit; // applied by the isMultiUnit step
  }

  dropCoreFieldsNotForType(type, data);
  return null;
}

async function saveSubmission(formType, formData, userId) {
  if (formType === "building") {
    const { buildingAbbreviation, portfolio, isMultiUnit, ...restData } =
      formData;

    const defaultFields = {
      address: "",
      buildingType: "",
      unitType: "",
      buildingName: "",
      floorNumber: "",
      totalFloors: "",
      isCondo: false,
      bedrooms: 0,
      bathrooms: 0,
      monthlyRent: 0,
      securityDeposit: 0,
      utilities: "",
      reasonPropertyLost: "",
      tenancyName: "",
    };

    return Building.create({
      buildingAbbreviation,
      portfolio,
      isMultiUnit: normalizeBoolean(isMultiUnit),
      formData: { ...defaultFields, ...restData },
      status: formData.status || "vacant",
      createdBy: userId,
    });
  }
  if (formType === "portfolio") {
    const { portfolioAbbreviation, portfolioName, ownerIds, ...restData } =
      formData;
    return Portfolio.create({
      portfolioName,
      portfolioAbbreviation,
      formData: restData,
      createdBy: userId,
    });
  }
  throw new Error("Unsupported form type");
}

const DECIMAL_2 = /^(\d+\.?\d{0,2}|\.\d{1,2})$/;

const BUILDING_NUMERIC_RULES = {
  totalFloors: { pattern: /^\d+$/, label: "Total Floors" },
  monthlyRent: { pattern: DECIMAL_2, label: "Monthly Rent" },
  securityDeposit: { pattern: DECIMAL_2, label: "Security Deposit" },
};

const validateBuildingNumbers = (data) =>
  Object.entries(BUILDING_NUMERIC_RULES)
    .filter(
      ([key]) =>
        data[key] !== undefined && data[key] !== null && data[key] !== "",
    )
    .filter(([key, rule]) => !rule.pattern.test(String(data[key]).trim()))
    .map(([, rule]) => `"${rule.label}" must be a valid number`);

// ── Pets (top-level buildings only; stored in formData.pets) ──
const PET_OPTIONS = ["pet_program", "pet_friendly", "no_pets"];
const PET_TYPES = [
  ["canine", "Canine"],
  ["feline", "Feline"],
  ["caged", "Caged"],
  ["tanked", "Tanked"],
];
const PET_SIZES = ["small", "medium", "large"];
const PET_COUNT = /^\d{1,2}$/; // whole number 0–99
const EMPTY_PET_ROW = { allowed: false, count: "", size: "", monthlyFee: "" };

// Like normalizeRepairs → { value, errors }. Rows are kept only for
// "pet_friendly" and only when allowed; everything else is stored empty.
function normalizePets(input) {
  const src = input && typeof input === "object" ? input : {};
  const errors = [];
  const option = isBlankValue(src.option) ? null : src.option;
  if (option !== null && !PET_OPTIONS.includes(option)) {
    errors.push("Invalid pets option");
  }

  const isFriendly = option === "pet_friendly";
  const srcTypes = src.types && typeof src.types === "object" ? src.types : {};
  const types = {};
  PET_TYPES.forEach(([key, label]) => {
    const row =
      srcTypes[key] && typeof srcTypes[key] === "object" ? srcTypes[key] : {};
    if (!isFriendly || normalizeBoolean(row.allowed) !== true) {
      types[key] = { ...EMPTY_PET_ROW };
      return;
    }
    const count = isBlankValue(row.count) ? "" : String(row.count).trim();
    const size = isBlankValue(row.size) ? "" : String(row.size).trim();
    const monthlyFee = isBlankValue(row.monthlyFee)
      ? ""
      : String(row.monthlyFee).trim();
    if (count && !PET_COUNT.test(count)) {
      errors.push(`${label}: # must be a whole number from 0 to 99`);
    }
    if (size && !PET_SIZES.includes(size)) {
      errors.push(`${label}: Size must be Small, Medium or Large`);
    }
    if (monthlyFee && !DECIMAL_2.test(monthlyFee)) {
      errors.push(`${label}: Monthly fee must be a valid amount`);
    }
    types[key] = {
      allowed: true,
      count: count && PET_COUNT.test(count) ? String(Number(count)) : count,
      size,
      monthlyFee,
    };
  });

  return { value: { option, types }, errors };
}

// ── Lawn and Snow (top-level single family only; formData.lawnSnow) ──
const LAWN_SNOW_RULES = {
  whenVacant: {
    values: ["rc", "landlord"],
    message: "Lawn and Snow: When Vacant must be RC or Landlord",
  },
  whenRented: {
    values: ["tenant", "included"],
    message: "Lawn and Snow: When Rented must be Tenant or Included",
  },
};

// Like normalizePets → { value, errors }. Stores exactly the two keys
// ("" = not set); any other key is dropped.
function normalizeLawnSnow(input) {
  const src = input && typeof input === "object" ? input : {};
  const errors = [];
  const value = {};
  Object.entries(LAWN_SNOW_RULES).forEach(([key, rule]) => {
    const v = isBlankValue(src[key]) ? "" : src[key];
    if (v !== "" && !rule.values.includes(v)) errors.push(rule.message);
    value[key] = rule.values.includes(v) ? v : "";
  });
  return { value, errors };
}

// ========================= Buildings =========================
// create buildings
exports.createBuilding = async (req, res) => {
  try {
    // Optional: without an active building template only the core checks run
    const template = await FormTemplate.findOne({
      formType: "building",
      isActive: true,
    });

    const formData = req.body;

    if (!formData.portfolio) {
      return sendError(res, "Portfolio is required", 400);
    }

    if (formData.portfolio) {
      const check = await findAssignablePortfolioOrError(
        req.user,
        formData.portfolio,
      );
      if (check.error) return sendError(res, check.error, check.status);
    }

    // Building type decides multi-unit; a contradicting isMultiUnit → 400
    if (!BUILDING_TYPES.includes(formData.buildingType)) {
      return sendError(
        res,
        "Building type is required (Single family or Multi family)",
        400,
      );
    }
    if (contradictsType(formData.buildingType, formData.isMultiUnit)) {
      return sendError(res, TYPE_MISMATCH, 400);
    }
    formData.isMultiUnit = formData.buildingType === "multi_family";

    // Building Name/Number: required for both types on create
    if (!String(formData.buildingAbbreviation ?? "").trim()) {
      return sendError(res, "Building Name/Number is required", 400);
    }

    dropCoreFieldsNotForType(formData.buildingType, formData);

    // Pets: only checked/stored when the client sends it
    if (formData.pets !== undefined) {
      const pets = normalizePets(formData.pets);
      if (pets.errors.length)
        return sendError(res, [...new Set(pets.errors)].join(", "), 400);
      formData.pets = pets.value;
    }

    // Lawn and Snow (single family; dropped above for multi family): only
    // checked/stored when the client sends it
    if (formData.lawnSnow !== undefined) {
      const lawnSnow = normalizeLawnSnow(formData.lawnSnow);
      if (lawnSnow.errors.length)
        return sendError(res, lawnSnow.errors.join(", "), 400);
      formData.lawnSnow = lawnSnow.value;
    }

    const numberErrors = validateBuildingNumbers(formData);
    if (numberErrors.length)
      return sendError(res, numberErrors.join(", "), 400);

    const errors = template ? validateAgainstTemplate(template, formData) : [];
    if (errors.length) return sendError(res, errors.join(", "), 400);

    const doc = await saveSubmission("building", formData, req.user._id);
    AuditService.logActivity({ entityType: "building", entityId: doc._id, action: "created", actionDetails: `Building ${doc.buildingAbbreviation || doc.formData?.address || doc._id} created`, buildingId: doc._id, portfolioId: doc.portfolio, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});
    return sendSuccess(res, "Building created", { building: doc }, 201);
  } catch (err) {
    return sendError(res, err.message || "Failed to create building", 500);
  }
};

// building details
exports.getBuildingDetails = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureBuildingInScope(req, res, id, { allowClerkAssigned: true })))
      return;

    const building = await Building.findById(id)
      .populate("createdBy", "preferredName email")
      .populate("portfolio", "portfolioAbbreviation")
      .populate("parentBuilding", "buildingAbbreviation formData.address");

    if (!building) return sendError(res, "Building not found", 404);

    // Get all relevant templates
    const [buildingTemplate, inspectionTemplate, marketingTemplate] =
      await Promise.all([
        FormTemplate.findOne({
          formType: "building",
          isActive: true,
        }),
        FormTemplate.findOne({
          formType: "inspection",
          isActive: true,
        }),
        FormTemplate.findOne({
          formType: "marketing",
          isActive: true,
        }),
      ]);

    // if (!buildingTemplate) {
    //   return sendError(res, "Building form template not found", 404);
    // }

    let units = [];
    if (building.isMultiUnit) {
      units = await Building.find({ parentBuilding: building._id })
        .select(
          "unitNumber buildingAbbreviation status formData.bedrooms formData.bathrooms formData.monthlyRent",
        )
        .sort({ unitNumber: 1 })
        .lean();
    }

    return sendSuccess(res, "Building details fetched", {
      building: {
        ...building.toObject(),
        formData: {
          buildingAbbreviation: building.buildingAbbreviation,
          ...building.formData,
        },
        // Include inspection and marketing data if they exist
        inspectionData: building.inspectionData || {},
        marketingData: building.marketingData || {},
      },
      units,
      template: buildingTemplate || null,
      inspectionTemplate: inspectionTemplate || null,
      marketingTemplate: marketingTemplate || null,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch building details",
      500,
    );
  }
};

// Owners attached to a building through its portfolio
exports.getBuildingOwners = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return sendError(res, "Invalid building id", 400);
    }

    // Team scope (shared building rule) — Admin unscoped
    if (!(await isBuildingInScope(req.user, id))) {
      return sendError(res, "Building not found", 404);
    }

    const building = await Building.findById(id).select("portfolio").lean();
    if (!building) return sendError(res, "Building not found", 404);

    const portfolio = building.portfolio
      ? await Portfolio.findById(building.portfolio)
          .select("portfolioName status owners")
          .lean()
      : null;
    if (!portfolio) {
      return sendSuccess(res, "Building owners fetched", {
        portfolio: null,
        owners: [],
      });
    }

    const owners = portfolio.owners?.length
      ? await User.find({
          _id: { $in: portfolio.owners },
          role: "Owner",
          isActive: true,
        })
          .select("preferredName firstName lastName fullName email phone")
          .lean()
      : [];

    // Contact card ids for all owners in one query (active cards only)
    const contactByUser = new Map();
    if (owners.length) {
      const contacts = await Contact.find({
        user: { $in: owners.map((o) => o._id) },
        contactType: "Owner",
        isActive: true,
      })
        .select("_id user")
        .lean();
      for (const c of contacts) {
        const key = String(c.user);
        if (!contactByUser.has(key)) contactByUser.set(key, c._id);
      }
    }

    return sendSuccess(res, "Building owners fetched", {
      portfolio: {
        id: portfolio._id,
        name: portfolio.portfolioName,
        status: portfolio.status,
      },
      owners: owners.map((o) => ({
        ownerId: o._id,
        contactCardId: contactByUser.get(String(o._id)) || null,
        name:
          o.preferredName ||
          [o.firstName, o.lastName].filter(Boolean).join(" ") ||
          o.fullName ||
          "",
        phone: o.phone || "",
        email: o.email || "",
      })),
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch building owners",
      500,
    );
  }
};

// get all buildings
exports.getAllBuildings = async (req, res) => {
  try {
    const {
      portfolioId,
      onlyCities,
      page = 1,
      limit = 10,
      search = "",
      buildingFilter,
      statusFilter,
      unitTypeFilter,
      sortBy,
      sortOrder = "asc",
    } = req.query;

    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const skip = (pageNum - 1) * limitNum;

    const allowedUserIds = await resolveTeamUserIds(req.user);

    const query = {};
    query.parentBuilding = null;

    const andConditions = [];

    // Apply team scope — null means Admin (no restriction)
    if (allowedUserIds !== null) {
      query.createdBy = { $in: allowedUserIds };
    }

    // Build query object
    if (portfolioId && portfolioId !== "All") {
      query.portfolio = portfolioId;
    }
    if (onlyCities && onlyCities === "true") {
      // Return only unique cities
      const cities = await Building.distinct("formData.city", query);
      return sendSuccess(res, "Cities fetched successfully", { cities });
    }

    if (statusFilter && statusFilter !== "All") {
      query.status = statusFilter;
    }

    if (unitTypeFilter && unitTypeFilter !== "All") {
      query["formData.unitType"] = unitTypeFilter;
    }

    // Non-strings count as empty; input is matched literally (escaped)
    if (
      typeof buildingFilter === "string" &&
      buildingFilter &&
      buildingFilter !== "All"
    ) {
      const buildingPattern = escapeRegex(buildingFilter);
      andConditions.push({
        $or: [
          {
            "formData.address": {
              $regex: buildingPattern,
              $options: "i",
            },
          },
          {
            buildingAbbreviation: {
              $regex: buildingPattern,
              $options: "i",
            },
          },
        ],
      });
    }

    if (typeof search === "string" && search) {
      const searchPattern = escapeRegex(search);
      andConditions.push({
        $or: [
          {
            "formData.fullAddress": {
              $regex: searchPattern,
              $options: "i",
            },
          },
          {
            "formData.address": {
              $regex: searchPattern,
              $options: "i",
            },
          },
          {
            buildingAbbreviation: {
              $regex: searchPattern,
              $options: "i",
            },
          },
        ],
      });
    }

    if (andConditions.length > 0) {
      query.$and = andConditions;
    }

    // Count before pagination
    const totalItems = await Building.countDocuments(query);

    let buildingsQuery = Building.find(query)
      .populate("createdBy", "preferredName email")
      .populate("portfolio", "portfolioAbbreviation _id");

    // Server-side sorting
    if (sortBy) {
      const sortableFieldMap = {
        address: "formData.address",
        fullAddress: "formData.address", // legacy sort key → address
        unitType: "formData.unitType",
        monthlyRent: "formData.monthlyRent",
        status: "status",
      };
      const mongoSortField = sortableFieldMap[sortBy] || sortBy;
      buildingsQuery = buildingsQuery.sort({
        [mongoSortField]: sortOrder === "desc" ? -1 : 1,
      });
    }

    const buildings = await buildingsQuery.skip(skip).limit(limitNum).lean();

    return sendSuccess(res, "Buildings fetched successfully", {
      buildings,
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(totalItems / limitNum),
        totalItems,
        itemsPerPage: limitNum,
        hasNextPage: pageNum < Math.ceil(totalItems / limitNum),
        hasPrevPage: pageNum > 1,
      },
      stats: {
        vacantCount: await Building.countDocuments({
          ...query,
          status: "vacant",
        }),
      },
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch buildings", 500);
  }
};

// Get buildings list for dropdowns & filters (no pagination, scoped to team)
exports.getBuildingsList = async (req, res) => {
  try {
    const { portfolioId, includeUnits } = req.query;

    const allowedUserIds = await resolveTeamUserIds(req.user);

    const query = {};

    // Apply team scope — null means Admin (no restriction)
    if (allowedUserIds !== null) {
      query.createdBy = { $in: allowedUserIds };
    }

    // Optionally filter by portfolio
    if (portfolioId && portfolioId !== "All") {
      query.portfolio = portfolioId;
    }

    if (includeUnits !== "true") {
      query.parentBuilding = null;
    }

    const buildings = await Building.find(query)
      .select(
        "buildingAbbreviation formData.address formData.city formData.buildingType portfolio isMultiUnit",
      )
      .populate("portfolio", "portfolioAbbreviation")
      .lean();

    // Shape the response to be dropdown-friendly
    const buildingList = buildings.map((b) => ({
      _id: b._id,
      label: b.formData?.address || b.buildingAbbreviation || b._id,
      buildingAbbreviation: b.buildingAbbreviation,
      address: b.formData?.address || "",
      city: b.formData?.city || "",
      portfolio: b.portfolio,
      isMultiUnit: b.isMultiUnit === true,
      buildingType: b.formData?.buildingType || "",
    }));

    return sendSuccess(res, "Building list fetched", {
      buildings: buildingList,
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch building list", 500);
  }
};

// update buildings
exports.updateBuilding = async (req, res) => {
  try {
    const { id } = req.params;
    const { inspectionData, marketingData, ...formData } = req.body;

    if (!(await ensureBuildingInScope(req, res, id))) return;

    const building = await Building.findById(id);
    if (!building) return sendError(res, "Building not found", 404);

    // Top-level buildings only: building type rules (unit saves unchanged)
    if (!building.parentBuilding) {
      const typeError = await checkBuildingTypeOnUpdate(building, formData);
      if (typeError) return sendError(res, typeError, 400);

      // Pets: only checked/stored when the client sends it
      if (formData.pets !== undefined) {
        const pets = normalizePets(formData.pets);
        if (pets.errors.length)
          return sendError(res, [...new Set(pets.errors)].join(", "), 400);
        formData.pets = pets.value;
      }

      // Lawn and Snow (single family; multi family dropped by the type check
      // above, stored value kept): only checked/stored when the client sends it
      if (formData.lawnSnow !== undefined) {
        const lawnSnow = normalizeLawnSnow(formData.lawnSnow);
        if (lawnSnow.errors.length)
          return sendError(res, lawnSnow.errors.join(", "), 400);
        formData.lawnSnow = lawnSnow.value;
      }
    } else {
      delete formData.pets; // units: pets ignored
      delete formData.lawnSnow; // units: Lawn and Snow ignored
    }

    // Track changes
    const changes = [];
    Object.keys(formData).forEach((key) => {
      // pets / lawnSnow are objects: compare by value so an unchanged save
      // isn't logged
      if (
        (key === "pets" || key === "lawnSnow") &&
        JSON.stringify(building.formData[key] ?? null) ===
          JSON.stringify(formData[key])
      ) {
        return;
      }
      if (building.formData[key] !== formData[key]) {
        changes.push({
          field: key,
          oldValue: building.formData[key],
          newValue: formData[key],
        });
      }
    });

    // Optional: without an active building template only the core checks run
    const template = await FormTemplate.findOne({
      formType: "building",
      isActive: true,
    });

    if (formData.isMultiUnit !== undefined) {
      const nextIsMultiUnit = normalizeBoolean(formData.isMultiUnit);
      if (building.parentBuilding && nextIsMultiUnit) {
        return sendError(
          res,
          "A unit cannot itself be marked as a Multi-Unit Building",
          400,
        );
      }
      if (building.isMultiUnit && !nextIsMultiUnit) {
        const unitCount = await Building.countDocuments({
          parentBuilding: building._id,
        });
        if (unitCount > 0) {
          return sendError(
            res,
            `Cannot disable Multi-Unit Building — ${unitCount} unit(s) are still attached. Remove or reassign them first.`,
            400,
          );
        }
      }
      building.isMultiUnit = nextIsMultiUnit;
    }

    if (
      formData.buildingType === "multi_family" &&
      !formData.buildingAbbreviation
    ) {
      return sendError(
        res,
        "Building Abbreviation is required for Multi Family properties",
        400,
      );
    }

    const errors = template ? validateAgainstTemplate(template, formData) : [];
    if (errors.length) return sendError(res, errors.join(", "), 400);

    // Validate inspection data if provided
    if (inspectionData) {
      const inspectionTemplate = await FormTemplate.findOne({
        formType: "inspection",
        isActive: true,
      });

      if (inspectionTemplate) {
        const inspectionErrors = validateAgainstTemplate(
          inspectionTemplate,
          inspectionData,
        );
        if (inspectionErrors.length) {
          return sendError(
            res,
            "Inspection data errors: " + inspectionErrors.join(", "),
            400,
          );
        }
        building.inspectionData = inspectionData;
      }
    }

    // Validate marketing data if provided
    if (marketingData) {
      const marketingTemplate = await FormTemplate.findOne({
        formType: "marketing",
        isActive: true,
      });

      if (marketingTemplate) {
        const marketingErrors = validateAgainstTemplate(
          marketingTemplate,
          marketingData,
        );
        if (marketingErrors.length) {
          return sendError(
            res,
            "Marketing data errors: " + marketingErrors.join(", "),
            400,
          );
        }
        building.marketingData = marketingData;
      }
    }

    if (formData.buildingAbbreviation !== undefined) {
      building.buildingAbbreviation = formData.buildingAbbreviation;
    }

    if (formData.portfolio !== undefined) {
      // Moving to another portfolio → it must be in scope; re-saving the
      // current one keeps the existing check only
      const check =
        String(formData.portfolio) !== String(building.portfolio)
          ? await findAssignablePortfolioOrError(req.user, formData.portfolio)
          : await findActivePortfolioOrError(formData.portfolio);
      if (check.error) return sendError(res, check.error, check.status);
      building.portfolio = formData.portfolio;
    }

    building.formData = { ...building.formData, ...formData };
    await building.save();

    await AuditService.logActivity({
      entityType: "building",
      entityId: id,
      action: "updated",
      actionDetails: `Building ${building.buildingAbbreviation} updated`,
      changes,
      performedBy: req.user._id,
      ipAddress: req.ip,
      userAgent: req.get("User-Agent"),
    });

    return sendSuccess(res, "Building updated successfully", {
      building,
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to update building", 500);
  }
};

// Bulk update buildings
exports.bulkUpdateBuildings = async (req, res) => {
  try {
    const updates = req.body.updates;

    if (!Array.isArray(updates) || updates.length === 0) {
      return sendError(res, "No building updates provided", 400);
    }

    const results = [];
    const auditEntries = [];

    // Fetched once; optional: without an active building template only the
    // core checks run
    const template = await FormTemplate.findOne({
      formType: "building",
      isActive: true,
    });

    for (const update of updates) {
      const { id, ...formData } = update;

      // Out-of-scope ids look like missing ones (Admin unscoped)
      const building = (await isBuildingInScope(req.user, id))
        ? await Building.findById(id)
        : null;
      if (!building) {
        results.push({ id, success: false, message: "Building not found" });
        continue;
      }

      const mergedData = {
        ...(building.formData?.toObject?.() || building.formData),
        ...formData,
      };

      // validate merged data
      const errors = template
        ? validateAgainstTemplate(template, mergedData)
        : [];
      if (errors.length) {
        results.push({ id, success: false, message: errors.join(", ") });
        continue;
      }

      const auditChanges = diffFormDoc(building, formData, Object.keys(formData));
      // Apply updates to top-level fields
      if (formData.buildingAbbreviation !== undefined) {
        building.buildingAbbreviation = formData.buildingAbbreviation;
      }

      if (formData.portfolio !== undefined) {
        const check =
          String(formData.portfolio) !== String(building.portfolio)
            ? await findAssignablePortfolioOrError(req.user, formData.portfolio)
            : await findActivePortfolioOrError(formData.portfolio);
        if (check.error) {
          results.push({ id, success: false, message: check.error });
          continue;
        }
        building.portfolio = formData.portfolio;
      }
      // Save merged formData
      building.formData = mergedData;

      await building.save();
      auditEntries.push({ entityType: "building", entityId: building._id, action: "updated", actionDetails: `Building ${building.buildingAbbreviation || building.formData?.address || building._id} updated (bulk)`, changes: auditChanges, buildingId: building.parentBuilding || building._id, portfolioId: building.portfolio, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") });

      results.push({ id, success: true, building });
    }
    AuditService.logMany(auditEntries).catch(() => {});

    return sendSuccess(res, "Bulk update completed", { results });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to bulk update buildings",
      500,
    );
  }
};

// delete buildings
exports.deleteBuilding = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureBuildingInScope(req, res, id))) return;

    const building = await Building.findById(id);
    if (!building) return sendError(res, "Building not found", 404);

    if (building.isMultiUnit) {
      const unitCount = await Building.countDocuments({ parentBuilding: id });
      if (unitCount > 0) {
        return sendError(
          res,
          `Cannot delete this building — ${unitCount} unit(s) are still attached. Delete or reassign the units first.`,
          400,
        );
      }
    }

    // Unit only: block while any unfinished WO / SA / IR is assigned to it.
    // Terminal statuses per model enum (an owner-cancelled WO is also "closed").
    if (building.parentBuilding) {
      const activeOn = (terminal) => ({
        unit: building._id,
        status: { $nin: terminal },
      });
      const [hasWO, hasSA, hasIR] = await Promise.all([
        WorkOrder.exists(activeOn(["closed"])),
        ServiceAgreement.exists(activeOn(["closed"])),
        InspectionRequestModel.exists(activeOn(["completed", "closed"])),
      ]);
      const blocking = [
        hasWO && "work orders",
        hasSA && "service agreements",
        hasIR && "inspection requests",
      ].filter(Boolean);
      if (blocking.length) {
        return sendError(
          res,
          `This unit has open ${blocking.join(" / ")}`,
          409,
        );
      }
    }

    await building.deleteOne();
    AuditService.logActivity({ entityType: "building", entityId: building._id, action: "deleted", actionDetails: `${building.parentBuilding ? `Unit ${building.unitNumber}` : `Building ${building.buildingAbbreviation || building.formData?.address || building._id}`} deleted`, buildingId: building.parentBuilding || building._id, portfolioId: building.portfolio, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Building deleted successfully");
  } catch (err) {
    return sendError(res, err.message || "Failed to delete building", 500);
  }
};

// Dynamic Inspection & Marketing Forms for Buildings
exports.getBuildingWithInspection = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureBuildingInScope(req, res, id, { allowClerkAssigned: true })))
      return;

    const building = await Building.findById(id)
      .populate("createdBy", "preferredName email")
      .populate("portfolio", "portfolioAbbreviation");

    if (!building) return sendError(res, "Building not found", 404);

    const buildingTemplate = await FormTemplate.findOne({
      formType: "building",
      isActive: true,
    });

    const inspectionTemplate = await FormTemplate.findOne({
      formType: "inspection",
      isActive: true,
    });

    return sendSuccess(res, "Building details with inspection fetched", {
      building: {
        ...building.toObject(),
        formData: {
          buildingAbbreviation: building.buildingAbbreviation,
          ...building.formData,
        },
      },
      buildingTemplate,
      inspectionTemplate,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch building details",
      500,
    );
  }
};

exports.getBuildingWithMarketing = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureBuildingInScope(req, res, id, { allowClerkAssigned: true })))
      return;

    const building = await Building.findById(id)
      .populate("createdBy", "preferredName email")
      .populate("portfolio", "portfolioAbbreviation");

    if (!building) return sendError(res, "Building not found", 404);

    const buildingTemplate = await FormTemplate.findOne({
      formType: "building",
      isActive: true,
    });

    const marketingTemplate = await FormTemplate.findOne({
      formType: "marketing",
      isActive: true,
    });

    return sendSuccess(res, "Building details with inspection fetched", {
      building: {
        ...building.toObject(),
        formData: {
          buildingAbbreviation: building.buildingAbbreviation,
          ...building.formData,
        },
      },
      buildingTemplate,
      marketingTemplate,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch building details",
      500,
    );
  }
};

// Update only inspection data for a building
exports.updateBuildingInspection = async (req, res) => {
  try {
    const { id } = req.params;
    const { inspectionData, requestId } = req.body;

    if (!(await ensureBuildingInScope(req, res, id, { allowClerkAssigned: true })))
      return;
    if (requestId && !(await isRequestForBuilding(req, requestId, id))) {
      return sendError(res, "Inspection request not found", 404);
    }

    const building = await Building.findById(id);
    if (!building) return sendError(res, "Building not found", 404);

    // Validate inspection data if provided
    if (inspectionData) {
      const inspectionTemplate = await FormTemplate.findOne({
        formType: "inspection",
        isActive: true,
      });

      if (inspectionTemplate) {
        const inspectionErrors = validateAgainstTemplate(
          inspectionTemplate,
          inspectionData,
        );
        if (inspectionErrors.length) {
          return sendError(
            res,
            "Inspection data errors: " + inspectionErrors.join(", "),
            400,
          );
        }
        building.inspectionData = inspectionData;

        // Check if form is complete (all required fields filled)
        const isFormComplete = checkFormCompletion(
          inspectionTemplate,
          inspectionData,
        );

        // If form is complete and requestId is provided, update inspection request
        if (isFormComplete && requestId) {
          const InspectionRequest = require("../../models/InspectionRequest");

          const inspectionRequest = await InspectionRequest.findById(requestId);

          // Allow completion for both "pending" and "scheduled" statuses
          if (
            inspectionRequest &&
            (inspectionRequest.status === "pending" ||
              inspectionRequest.status === "scheduled")
          ) {
            inspectionRequest.status = "completed";
            inspectionRequest.completeDate = new Date();
            await inspectionRequest.save();
            AuditService.logActivity({ entityType: "inspection_request", entityId: inspectionRequest._id, action: "completed", actionDetails: `Inspection request ${inspectionRequest.inspectionNumber} completed (inspection form filled)`, buildingId: building.parentBuilding || building._id, portfolioId: building.portfolio, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});
          }
        }
      } else {
        return sendError(res, "Inspection template not found", 404);
      }
    } else {
      return sendError(res, "Inspection data is required", 400);
    }

    await building.save();
    AuditService.logActivity({ entityType: "building", entityId: building._id, action: "updated", actionDetails: `Inspection form updated for ${building.buildingAbbreviation || building.formData?.address || "building"}`, buildingId: building.parentBuilding || building._id, portfolioId: building.portfolio, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Building inspection data updated successfully", {
      building,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to update building inspection",
      500,
    );
  }
};

// Update only marketing data for a building
exports.updateBuildingMarketing = async (req, res) => {
  try {
    const { id } = req.params;
    const { marketingData, requestId } = req.body; // Add requestId from request

    if (!(await ensureBuildingInScope(req, res, id, { allowClerkAssigned: true })))
      return;
    if (requestId && !(await isRequestForBuilding(req, requestId, id))) {
      return sendError(res, "Inspection request not found", 404);
    }

    const building = await Building.findById(id);
    if (!building) return sendError(res, "Building not found", 404);

    // Validate marketing data if provided
    if (marketingData) {
      const marketingTemplate = await FormTemplate.findOne({
        formType: "marketing",
        isActive: true,
      });

      if (marketingTemplate) {
        const marketingErrors = validateAgainstTemplate(
          marketingTemplate,
          marketingData,
        );
        if (marketingErrors.length) {
          return sendError(
            res,
            "Marketing data errors: " + marketingErrors.join(", "),
            400,
          );
        }
        building.marketingData = marketingData;

        // Check if form is complete (all required fields filled)
        const isFormComplete = checkFormCompletion(
          marketingTemplate,
          marketingData,
        );

        // If form is complete and requestId is provided, update inspection request
        if (isFormComplete && requestId) {
          const InspectionRequest = require("../../models/InspectionRequest");

          const inspectionRequest = await InspectionRequest.findById(requestId);
          if (inspectionRequest && ["pending", "scheduled"].includes(inspectionRequest.status)) {
            inspectionRequest.status = "completed";
            inspectionRequest.completeDate = new Date();
            await inspectionRequest.save();
            AuditService.logActivity({ entityType: "inspection_request", entityId: inspectionRequest._id, action: "completed", actionDetails: `Inspection request ${inspectionRequest.inspectionNumber} completed (marketing form filled)`, buildingId: building.parentBuilding || building._id, portfolioId: building.portfolio, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});
          }
        }
      } else {
        return sendError(res, "Marketing template not found", 404);
      }
    } else {
      return sendError(res, "Marketing data is required", 400);
    }

    await building.save();
    AuditService.logActivity({ entityType: "building", entityId: building._id, action: "updated", actionDetails: `Marketing form updated for ${building.buildingAbbreviation || building.formData?.address || "building"}`, buildingId: building.parentBuilding || building._id, portfolioId: building.portfolio, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Building marketing data updated successfully", {
      building,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to update building marketing",
      500,
    );
  }
};

// Helper function to check if form is complete
const checkFormCompletion = (template, formData) => {
  const requiredFields = template.fields.filter((field) => field.required);

  for (const field of requiredFields) {
    const val = formData[field.name];

    // Check if value is empty
    const isEmpty = (v) =>
      v === undefined ||
      v === null ||
      (typeof v === "string" && v.trim() === "") ||
      (Array.isArray(v) && v.length === 0);

    if (isEmpty(val)) {
      return false; // Form is incomplete
    }
  }

  return true; // All required fields are filled
};

// ========================= Portfolios =========================
// Create Portfolio
exports.createPortfolio = async (req, res) => {
  try {
    const template = await FormTemplate.findOne({
      formType: "portfolio",
      isActive: true,
    });

    if (!template)
      return sendError(res, "Portfolio form template not found", 404);

    const formData = req.body;
    const { ownerIds, ...portfolioData } = formData;

    if (
      !portfolioData.portfolioName ||
      portfolioData.portfolioName.trim() === ""
    ) {
      return sendError(res, "Portfolio Name is required", 400);
    }

    if (!portfolioData.portfolioAbbreviation) {
      return sendError(res, "Portfolio Abbreviation is required", 400);
    }

    const errors = validateAgainstTemplate(template, portfolioData);
    if (errors.length) return sendError(res, errors.join(", "), 400);

    // Validate owners if provided
    let validOwners = [];
    if (ownerIds && Array.isArray(ownerIds) && ownerIds.length > 0) {
      const owners = await User.find({ _id: { $in: ownerIds }, role: "Owner" });
      if (owners.length !== ownerIds.length) {
        return sendError(
          res,
          "One or more owners not found or invalid role",
          400,
        );
      }
      validOwners = owners.map((owner) => owner._id);
    }

    // Generate portfolio account number
    const portfolioAccountNumber = await generateAccountNumber({
      counterId: "portfolioAccountNumber",
      startFrom: 10000,
      minDigits: 5,
      maxDigits: 6,
    });

    // Create portfolio with owners
    const portfolio = await Portfolio.create({
      portfolioName: portfolioData.portfolioName,
      portfolioAbbreviation: portfolioData.portfolioAbbreviation,
      portfolioAccountNumber,
      formData: portfolioData,
      owners: validOwners,
      createdBy: req.user._id,
    });
    AuditService.logActivity({ entityType: "portfolio", entityId: portfolio._id, action: "created", actionDetails: `Portfolio ${portfolio.portfolioAbbreviation} (${portfolio.portfolioName}) created${validOwners.length ? ` with ${validOwners.length} owner(s)` : ""}`, portfolioId: portfolio._id, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    notifyAttachedOwners(portfolio._id, validOwners);

    // Populate owners for response
    await portfolio.populate(
      "owners",
      "firstName lastName email preferredName",
    );

    return sendSuccess(
      res,
      "Portfolio created successfully",
      { portfolio },
      201,
    );
  } catch (err) {
    // Handle duplicate account number error
    if (err.code === 11000 && err.keyPattern?.portfolioAccountNumber) {
      return sendError(
        res,
        "Duplicate portfolio account number generated. Please try again.",
        500,
      );
    }
    return sendError(res, err.message || "Failed to create portfolio", 500);
  }
};

// Portfolio Details
exports.getPortfolioDetails = async (req, res) => {
  try {
    const { id } = req.params;

    if (
      !(await ensurePortfolioInScope(req, res, id, { allowClerkAssigned: true }))
    )
      return;

    const portfolio = await Portfolio.findById(id)
      .populate("createdBy", "preferredName email")
      .populate(
        "owners",
        "preferredName firstName lastName email phone phoneNumber accountStatus",
      );

    if (!portfolio) return sendError(res, "Portfolio not found", 404);

    const template = await FormTemplate.findOne({
      formType: "portfolio",
      isActive: true,
    });

    return sendSuccess(res, "Portfolio details fetched", {
      portfolio: {
        ...portfolio.toObject(),
        portfolioName: portfolio.portfolioName,
        formData: {
          portfolioAbbreviation: portfolio.portfolioAbbreviation,
          ...portfolio.formData,
        },
      },
      template,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch portfolio details",
      500,
    );
  }
};

// Get all portfolios with pagination
exports.getAllPortfolios = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 10,
      search = "",
      portfolioFilter = "",
      buildingCount,
      managementFees,
      repairType,
      sortBy,
      sortOrder = "asc",
      statusFilter,
    } = req.query;

    // Convert to numbers
    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const skip = (pageNum - 1) * limitNum;

    // ── Resolve team scope ────────────────────────────────────────
    const allowedUserIds = await resolveTeamUserIds(req.user);

    let query = {};

    // Apply team scope — null means Admin (no restriction)
    if (allowedUserIds !== null) {
      query.createdBy = { $in: allowedUserIds };
    }

    if (statusFilter && statusFilter !== "All") {
      query.status = statusFilter;
    }

    // Search functionality
    // Non-strings count as empty; input is matched literally (escaped)
    if (typeof search === "string" && search) {
      const searchPattern = escapeRegex(search);
      query.$or = [
        { portfolioName: { $regex: searchPattern, $options: "i" } },
        { portfolioAbbreviation: { $regex: searchPattern, $options: "i" } },
      ];
    }

    // Filter by portfolio abbreviation
    if (portfolioFilter && portfolioFilter !== "All") {
      query.portfolioAbbreviation = portfolioFilter;
    }

    // Filter by repair type
    if (typeof repairType === "string" && repairType && repairType !== "All") {
      query["formData.repairType"] = {
        $regex: escapeRegex(repairType),
        $options: "i",
      };
    }

    // Fetch ALL portfolios that match the initial query (without pagination)
    const portfolios = await Portfolio.find(query)
      .populate("createdBy", "preferredName email")
      .lean();

    // Get building counts for each portfolio
    const portfoliosWithCounts = await Promise.all(
      portfolios.map(async (portfolio) => {
        const buildingCount = await Building.countDocuments({
          portfolio: portfolio._id,
        });

        return {
          ...portfolio,
          buildingCount,
          ownerCount: portfolio.owners?.length || 0,
          managementFees: portfolio.formData?.managementFees || "",
          repairType: portfolio.formData?.repairType || "",
          specialConsiderations:
            portfolio.formData?.specialConsiderations || "",
          assignedlandlorkClerk:
            portfolio.formData?.assignedlandlorkClerk || "",
        };
      }),
    );

    let filteredPortfolios = portfoliosWithCounts;

    // Filter by building count (exact match)
    if (buildingCount) {
      filteredPortfolios = filteredPortfolios.filter(
        (portfolio) => portfolio.buildingCount === parseInt(buildingCount),
      );
    }

    // Filter by management fees (partial match)
    if (managementFees) {
      filteredPortfolios = filteredPortfolios.filter((portfolio) => {
        const fees = portfolio.formData?.managementFees;
        return (
          fees &&
          fees.toString().toLowerCase().includes(managementFees.toLowerCase())
        );
      });
    }

    if (sortBy) {
      filteredPortfolios.sort((a, b) => {
        let aValue = a[sortBy];
        let bValue = b[sortBy];

        // Handle nested formData fields
        if (
          sortBy === "managementFees" ||
          sortBy === "repairType" ||
          sortBy === "specialConsiderations" ||
          sortBy === "assignedlandlorkClerk"
        ) {
          aValue = a.formData?.[sortBy] || "";
          bValue = b.formData?.[sortBy] || "";
        }

        // Handle empty/null values
        if (aValue === null || aValue === undefined || aValue === "—")
          aValue = "";
        if (bValue === null || bValue === undefined || bValue === "—")
          bValue = "";

        // Convert to string for comparison
        aValue = String(aValue).toLowerCase();
        bValue = String(bValue).toLowerCase();

        // Special handling for buildingCount (numeric sorting)
        if (sortBy === "buildingCount") {
          aValue = parseInt(aValue) || 0;
          bValue = parseInt(bValue) || 0;

          if (sortOrder === "asc") {
            return aValue - bValue;
          } else {
            return bValue - aValue;
          }
        }

        // Special handling for managementFees (extract numbers for sorting)
        if (sortBy === "managementFees") {
          const aNum = parseFloat(aValue.replace(/[^\d.-]/g, "")) || 0;
          const bNum = parseFloat(bValue.replace(/[^\d.-]/g, "")) || 0;

          if (sortOrder === "asc") {
            return aNum - bNum;
          } else {
            return bNum - aNum;
          }
        }

        // Default string comparison for other fields
        if (sortOrder === "asc") {
          return aValue.localeCompare(bValue);
        } else {
          return bValue.localeCompare(aValue);
        }
      });
    }

    // Get total count AFTER all filtering
    const totalFilteredCount = filteredPortfolios.length;

    // Apply pagination to filtered results
    const paginatedPortfolios = filteredPortfolios.slice(skip, skip + limitNum);

    return sendSuccess(res, "Portfolios fetched successfully", {
      portfolios: paginatedPortfolios, // ✅ Return paginated filtered results
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(totalFilteredCount / limitNum), // ✅ Use filtered count
        totalItems: totalFilteredCount, // ✅ Use filtered count
        itemsPerPage: limitNum,
        hasNextPage: pageNum < Math.ceil(totalFilteredCount / limitNum),
        hasPrevPage: pageNum > 1,
      },
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch portfolios", 500);
  }
};

// Get portfolio names/abbreviations only (for dropdowns & filters)
exports.getPortfoliosList = async (req, res) => {
  try {
    const allowedUserIds = await resolveTeamUserIds(req.user);
    const query = { status: "Active" };
    if (allowedUserIds !== null) {
      query.createdBy = { $in: allowedUserIds };
    }

    const portfolios = await Portfolio.find(query)
      .select("portfolioName portfolioAbbreviation")
      .lean();

    return sendSuccess(res, "Portfolio list fetched", { portfolios });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

// Update Portfolio
exports.updatePortfolio = async (req, res) => {
  try {
    const { id } = req.params;
    const formData = req.body;
    const { ownerIds, ...portfolioData } = formData;

    if (!(await ensurePortfolioInScope(req, res, id))) return;

    // Ensure portfolio exists
    const portfolio = await Portfolio.findById(id);
    if (!portfolio) return sendError(res, "Portfolio not found", 404);

    // Validate against template
    const template = await FormTemplate.findOne({
      formType: "portfolio",
      isActive: true,
    });
    if (!template)
      return sendError(res, "Portfolio form template not found", 404);

    if (
      !portfolioData.portfolioName ||
      portfolioData.portfolioName.trim() === ""
    ) {
      return sendError(res, "Portfolio Name is required", 400);
    }

    if (!portfolioData.portfolioAbbreviation) {
      return sendError(res, "Portfolio Abbreviation is required", 400);
    }

    const errors = validateAgainstTemplate(template, portfolioData);
    if (errors.length) return sendError(res, errors.join(", "), 400);

    const auditBefore = portfolio.toObject();
    const ownersBefore = new Set(portfolio.owners.map(String));

    // Validate and update owners if provided
    if (ownerIds && Array.isArray(ownerIds)) {
      const owners = await User.find({ _id: { $in: ownerIds }, role: "Owner" });
      if (owners.length !== ownerIds.length) {
        return sendError(
          res,
          "One or more owners not found or invalid role",
          400,
        );
      }
      portfolio.owners = owners.map((owner) => owner._id);
    }

    // Apply updates to portfolio fields
    if (portfolioData.portfolioName !== undefined)
      portfolio.portfolioName = portfolioData.portfolioName;
    if (portfolioData.portfolioAbbreviation !== undefined)
      portfolio.portfolioAbbreviation = portfolioData.portfolioAbbreviation;

    // Merge formData
    portfolio.formData = { ...portfolio.formData, ...portfolioData };

    await portfolio.save();
    AuditService.logActivity({ entityType: "portfolio", entityId: portfolio._id, action: "updated", actionDetails: `Portfolio ${portfolio.portfolioAbbreviation} updated`, changes: diffFormDoc(auditBefore, portfolio, [...Object.keys(portfolioData), ...(ownerIds ? ["owners"] : [])]), portfolioId: portfolio._id, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    notifyAttachedOwners(
      portfolio._id,
      portfolio.owners.filter((o) => !ownersBefore.has(String(o))),
    );

    // Populate owners for response
    await portfolio.populate(
      "owners",
      "firstName lastName email preferredName",
    );

    return sendSuccess(res, "Portfolio updated successfully", { portfolio });
  } catch (err) {
    return sendError(res, err.message || "Failed to update portfolio", 500);
  }
};

// Bulk Update Portfolio
exports.bulkUpdatePortfolios = async (req, res) => {
  try {
    const updates = req.body.updates;

    if (!Array.isArray(updates) || updates.length === 0) {
      return sendError(res, "No portfolio updates provided", 400);
    }

    const results = [];
    const auditEntries = [];

    for (const update of updates) {
      const { id, ...formData } = update;

      // Out-of-scope ids look like missing ones (Admin unscoped)
      const portfolio = (await isPortfolioInScope(req.user, id))
        ? await Portfolio.findById(id)
        : null;
      if (!portfolio) {
        results.push({ id, success: false, message: "Portfolio not found" });
        continue;
      }

      const template = await FormTemplate.findOne({
        formType: "portfolio",
        isActive: true,
      });
      if (!template) {
        results.push({ id, success: false, message: "Template not found" });
        continue;
      }

      const mergedData = {
        ...(portfolio.formData?.toObject?.() || portfolio.formData),
        ...formData,
      };

      const errors = validateAgainstTemplate(template, mergedData);
      if (errors.length) {
        results.push({ id, success: false, message: errors.join(", ") });
        continue;
      }

      const auditBefore = portfolio.toObject();
      // Apply updates
      if (formData.portfolioName !== undefined)
        portfolio.portfolioName = formData.portfolioName;
      if (formData.portfolioAbbreviation !== undefined)
        portfolio.portfolioAbbreviation = formData.portfolioAbbreviation;

      portfolio.formData = mergedData;

      await portfolio.save();
      auditEntries.push({ entityType: "portfolio", entityId: portfolio._id, action: "updated", actionDetails: `Portfolio ${portfolio.portfolioAbbreviation} updated (bulk)`, changes: diffFormDoc(auditBefore, portfolio, Object.keys(formData)), portfolioId: portfolio._id, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") });

      results.push({ id, success: true, portfolio });
    }
    AuditService.logMany(auditEntries).catch(() => {});

    return sendSuccess(res, "Bulk update completed", { results });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to bulk update portfolios",
      500,
    );
  }
};

// Update Portfolio Status
exports.updatePortfolioStatus = async (req, res) => {
  try {
    const { ids, status } = req.body;

    if (!Array.isArray(ids) || ids.length === 0) {
      return sendError(res, "Portfolio id(s) are required", 400);
    }
    if (!ALLOWED_PORTFOLIO_STATUSES.includes(status)) {
      return sendError(
        res,
        `status must be one of: ${ALLOWED_PORTFOLIO_STATUSES.join(", ")}`,
        400,
      );
    }

    // Team scope: out-of-scope ids end up in `notFound` (Admin unscoped)
    const scopeFilter = await getPortfolioScopeFilter(req.user);
    const portfolios = await Portfolio.find(
      scopeFilter
        ? { $and: [{ _id: { $in: ids } }, scopeFilter] }
        : { _id: { $in: ids } },
    )
      .select("_id portfolioAbbreviation owners status")
      .lean();

    if (portfolios.length === 0) {
      return sendError(res, "No matching portfolios found", 404);
    }

    const foundIds = portfolios.map((p) => String(p._id));
    const notFound = ids.map(String).filter((id) => !foundIds.includes(id));

    const toChange = portfolios.filter(
      (p) => (p.status || "Active") !== status,
    );
    const toChangeIds = toChange.map((p) => String(p._id));

    if (toChangeIds.length > 0) {
      await Portfolio.updateMany(
        { _id: { $in: toChangeIds } },
        {
          $set: {
            status,
            statusChangedAt: new Date(),
            statusChangedBy: req.user._id,
          },
        },
      );

      if (status === "Deactivated") {
        const ownerIds = [
          ...new Set(toChange.flatMap((p) => p.owners.map(String))),
        ];
        await invalidateSessionsForOwnersWithNoActivePortfolio(ownerIds);
      }

      await Promise.all(
        toChange.map((p) =>
          AuditService.logActivity({
            entityType: "portfolio",
            entityId: p._id,
            action: "updated",
            actionDetails: `Portfolio ${p.portfolioAbbreviation} ${status.toLowerCase()}`,
            changes: [
              {
                field: "status",
                oldValue: p.status || "Active",
                newValue: status,
              },
            ],
            performedBy: req.user._id,
            ipAddress: req.ip,
            userAgent: req.get("User-Agent"),
          }),
        ),
      );
    }

    return sendSuccess(
      res,
      toChangeIds.length > 0
        ? `Portfolio(s) ${status.toLowerCase()} successfully`
        : `Selected portfolio(s) are already ${status.toLowerCase()}`,
      {
        updatedCount: toChangeIds.length, // real count, not "matched" count
        updatedIds: toChangeIds,
        alreadyInStatusCount: portfolios.length - toChangeIds.length,
        notFound,
      },
    );
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to update portfolio status",
      500,
    );
  }
};

// Delete Portfolio
exports.deletePortfolio = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensurePortfolioInScope(req, res, id))) return;

    const portfolio = await Portfolio.findById(id);
    if (!portfolio) return sendError(res, "Portfolio not found", 404);

    const ownerIds = [...new Set((portfolio.owners || []).map(String))];
    await portfolio.deleteOne();

    // Owners left with portfolios but none Active; never fails the delete
    await invalidateSessionsForOwnersWithNoActivePortfolio(ownerIds).catch(
      () =>
        console.error(
          "Ending owner sessions failed after portfolio delete:",
          String(portfolio._id),
        ),
    );
    AuditService.logActivity({ entityType: "portfolio", entityId: portfolio._id, action: "deleted", actionDetails: `Portfolio ${portfolio.portfolioAbbreviation} deleted`, portfolioId: portfolio._id, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Portfolio deleted successfully");
  } catch (err) {
    return sendError(res, err.message || "Failed to delete portfolio", 500);
  }
};

// Get All buildings by Portfolio
exports.getBuildingsByPortfolio = async (req, res) => {
  try {
    const { portfolioId } = req.params;

    if (
      !(await ensurePortfolioInScope(req, res, portfolioId, {
        allowClerkAssigned: true,
      }))
    )
      return;

    // Ensure portfolio exists
    const portfolio = await Portfolio.findById(portfolioId)
      .populate("createdBy", "preferredName email")
      .populate("owners", "preferredName email phoneNumber");
    if (!portfolio) return sendError(res, "Portfolio not found", 404);

    // Fetch all buildings under this portfolio
    const buildings = await Building.find({
      portfolio: portfolioId,
      parentBuilding: null, // exclude units — only top-level buildings belong in this list
    })
      .populate("createdBy", "preferredName email")
      .populate("portfolio", "portfolioAbbreviation")
      .lean();

    return sendSuccess(res, "Buildings for portfolio fetched successfully", {
      portfolio: {
        ...portfolio.toObject(),
        formData: {
          portfolioAbbreviation: portfolio.portfolioAbbreviation,
          ...(portfolio.formData || {}),
        },
      },
      buildings: buildings.map((b) => ({
        id: b._id,
        _id: b._id,
        buildingAbbreviation: b.buildingAbbreviation,
        address: b.formData?.address || "",
        fullAddress: b.formData?.fullAddress || "",
        city: b.formData?.city || "",
        status: b.status || "vacant",
        monthlyRent: b.formData?.monthlyRent || 0,
        buildingType: b.formData?.buildingType || "",
        isMultiUnit: b.isMultiUnit || false,
        managementFee: b.formData?.managementFee ?? "",
        assignedPropertyManager: b.formData?.assignedPropertyManager || null,
      })),
    });
  } catch (err) {
    return sendError(res, err);
  }
};

// ── Portfolio / Building landing cards ──────────────────────────────────────
// Open = primary status "open", not marked Completed by the vendor,
// and not an owner request still waiting for approval (no work yet).
// One definition for every "Open work orders" card (shared rule)
const buildOpenWorkOrderFilter = async (buildingIds) => ({
  building: { $in: buildingIds },
  ...(await buildOpenWorkOrderMatch()),
});

// "1,700.50", "$1700", 1700 → 1700.5 (anything invalid → 0)
const toAmount = (v) => {
  const n = Number(String(v ?? "").replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
};

exports.getPortfolioStats = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return sendError(res, "Invalid portfolio id", 400);
    }
    if (!(await isPortfolioInScope(req.user, id))) {
      return sendError(res, "Portfolio not found", 404);
    }

    const exists = await Portfolio.exists({ _id: id });
    if (!exists) return sendError(res, "Portfolio not found", 404);

    // This portfolio's buildings + the units inside them
    const parentIds = await Building.find({ portfolio: id }).distinct("_id");
    const buildingIds = parentIds.length
      ? await Building.find({
          $or: [
            { _id: { $in: parentIds } },
            { parentBuilding: { $in: parentIds } },
          ],
        }).distinct("_id")
      : [];

    const openWorkOrders = buildingIds.length
      ? await WorkOrder.countDocuments(
          await buildOpenWorkOrderFilter(buildingIds),
        )
      : 0;

    return sendSuccess(res, "Portfolio stats fetched", {
      openWorkOrders,
      // Not built yet: static 0 until those modules exist
      tenantsOnEviction: 0,
      vacancyProspects: 0,
      tenancies: 0,
      upcomingRentIncreases: 0,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch portfolio stats",
      500,
    );
  }
};

// GET building landing cards
exports.getBuildingStats = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return sendError(res, "Invalid building id", 400);
    }
    if (!(await isBuildingInScope(req.user, id))) {
      return sendError(res, "Building not found", 404);
    }

    const building = await Building.findById(id)
      .select("isMultiUnit parentBuilding formData.monthlyRent")
      .lean();
    if (!building) return sendError(res, "Building not found", 404);

    // A multi-unit building's numbers include its units
    const units =
      building.isMultiUnit && !building.parentBuilding
        ? await Building.find({ parentBuilding: building._id })
            .select("_id formData.monthlyRent")
            .lean()
        : [];

    const buildingIds = [building._id, ...units.map((u) => u._id)];

    // Unit → its unit-level WOs + legacy rows stored with building = unit;
    // parent / single building → unchanged
    const openWorkOrders = await WorkOrder.countDocuments(
      building.parentBuilding
        ? {
            $or: [{ unit: building._id }, { building: building._id }],
            ...(await buildOpenWorkOrderMatch()),
          }
        : await buildOpenWorkOrderFilter(buildingIds),
    );

    // Rent: multi-unit → total of the units' rents; otherwise its own rent
    const unitRentTotal = units.reduce(
      (sum, u) => sum + toAmount(u.formData?.monthlyRent),
      0,
    );
    const rentBasis = unitRentTotal > 0 ? "units" : "building";
    const currentRent =
      rentBasis === "units"
        ? unitRentTotal
        : toAmount(building.formData?.monthlyRent);

    return sendSuccess(res, "Building stats fetched", {
      openWorkOrders,
      currentRent: Math.round(currentRent * 100) / 100,
      rentBasis, // "units" | "building"
      unitCount: units.length,
      // Not built yet: static 0 until the prospects module exists
      totalProspects: 0,
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch building stats", 500);
  }
};

// ── Portfolio Summary edit — rules ──────────────────────────────────────────
const REPAIR_OPTIONS = [
  "diy_landlord",
  "preferred_vendor_list",
  "renters_choice_vendors",
];
const PREFERRED_VENDOR_KEYS = [
  "electricianName",
  "plumberName",
  "hvacName",
  "applianceName",
  "landscaperName",
];
const BUILDING_EDIT_STATUSES = ["vacant", "occupied", "deactivated"]; // = Building schema enum
const MANAGEMENT_FEE_TYPE_VALUES = ["flat", "percent", "greater"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BUILDING_UPDATES = 500;

const isBlank = (v) => v === undefined || v === null || v === "";
const cleanStr = (v, max = 200) =>
  typeof v === "string" ? v.trim().slice(0, max) : "";
const cleanAmount = (v) => (isBlank(v) ? "" : String(v).trim());
const isValidAmount = (v) => isBlank(v) || DECIMAL_2.test(String(v).trim());
const isValidPercent = (v) =>
  isBlank(v) || (DECIMAL_2.test(String(v).trim()) && Number(v) <= 100);

function normalizeRepairs(input) {
  const src = input && typeof input === "object" ? input : {};
  const errors = [];
  const option = isBlank(src.option) ? null : src.option;

  if (option !== null && !REPAIR_OPTIONS.includes(option)) {
    errors.push("Invalid Repairs & Maintenance option");
  }
  if (!isValidAmount(src.spendingLimit)) {
    errors.push('"Spending Limit" must be a valid amount');
  }

  // Vendor names only make sense for "Use Preferred Vendor List"
  const isPreferred = option === "preferred_vendor_list";
  const value = {
    option,
    spendingLimit: cleanAmount(src.spendingLimit),
    spendingConsideration: cleanStr(src.spendingConsideration, 2000),
  };
  PREFERRED_VENDOR_KEYS.forEach((key) => {
    value[key] = isPreferred ? cleanStr(src[key], 120) : "";
  });

  return { value, errors };
}

// Builds a $set for ONE building from whitelisted fields only
function normalizeBuildingEdit(input) {
  const errors = [];
  const set = {};

  if (input.status !== undefined) {
    if (BUILDING_EDIT_STATUSES.includes(input.status))
      set.status = input.status;
    else errors.push("Invalid building occupancy status");
  }

  if (input.monthlyRent !== undefined) {
    if (isValidAmount(input.monthlyRent))
      set["formData.monthlyRent"] = cleanAmount(input.monthlyRent);
    else errors.push('"Rent" must be a valid amount');
  }

  if (input.managementFee !== undefined) {
    const fee =
      input.managementFee && typeof input.managementFee === "object"
        ? input.managementFee
        : {};
    const type = fee.type || "flat";
    if (!MANAGEMENT_FEE_TYPE_VALUES.includes(type))
      errors.push("Invalid management fee type");
    if (!isValidAmount(fee.flatAmount))
      errors.push('"Management Fee" amount must be a valid amount');
    if (!isValidPercent(fee.percent))
      errors.push('"Management Fee" % must be between 0 and 100');
    set["formData.managementFee"] = {
      type,
      flatAmount: cleanAmount(fee.flatAmount),
      percent: cleanAmount(fee.percent),
    };
  }

  if (input.assignedPropertyManager !== undefined) {
    set["formData.assignedPropertyManager"] = {
      name: cleanStr(input.assignedPropertyManager?.name, 120),
    };
  }

  return { set, errors };
}

exports.updatePortfolioSummary = async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    return sendError(res, "Invalid portfolio id", 400);
  }
  try {
    if (!(await isPortfolioInScope(req.user, id))) {
      return sendError(res, "Portfolio not found", 404);
    }
  } catch (err) {
    return sendError(res, err.message || "Failed to update portfolio", 500);
  }

  const session = await mongoose.startSession();
  try {
    const body = req.body || {};

    const portfolio = await Portfolio.findById(id);
    if (!portfolio) return sendError(res, "Portfolio not found", 404);
    if (portfolio.status === "Deactivated") {
      return sendError(res, "Reactivate the portfolio before editing it.", 400);
    }

    const errors = [];

    // ── Portfolio fields (account number is never accepted) ──
    const portfolioName = cleanStr(body.portfolioName, 150);
    const portfolioAbbreviation = cleanStr(body.portfolioAbbreviation, 50);
    if (!portfolioName) errors.push("Portfolio Name is required");
    if (!portfolioAbbreviation)
      errors.push("Portfolio Abbreviation is required");

    const managementStartDate = cleanStr(body.managementStartDate, 10);
    if (
      managementStartDate &&
      (!ISO_DATE.test(managementStartDate) ||
        Number.isNaN(Date.parse(managementStartDate)))
    ) {
      errors.push("Management Start Date is invalid");
    }

    // Repairs & Maintenance is optional — only touched when the client sends it
    const repairs =
      body.repairsMaintenance !== undefined
        ? normalizeRepairs(body.repairsMaintenance)
        : null;
    if (repairs) errors.push(...repairs.errors);

    // ── Buildings (only the rows the user changed) ──
    const buildingInputs = Array.isArray(body.buildings) ? body.buildings : [];
    if (buildingInputs.length > MAX_BUILDING_UPDATES) {
      errors.push("Too many building updates in one request");
    }

    const buildingOps = [];
    buildingInputs.forEach((b) => {
      if (!b || !mongoose.isValidObjectId(b.id)) {
        errors.push("Invalid building id");
        return;
      }
      const { set, errors: rowErrors } = normalizeBuildingEdit(b);
      errors.push(...rowErrors);
      if (Object.keys(set).length > 0) {
        buildingOps.push({
          updateOne: {
            // Scoped to THIS portfolio's top-level buildings only
            filter: {
              _id: b.id,
              portfolio: portfolio._id,
              parentBuilding: null,
            },
            update: { $set: set },
          },
        });
      }
    });

    if (errors.length) {
      return sendError(res, [...new Set(errors)].join(", "), 400);
    }

    // Every building must belong to this portfolio
    if (buildingOps.length) {
      const ids = [
        ...new Set(buildingOps.map((op) => String(op.updateOne.filter._id))),
      ];
      const owned = await Building.countDocuments({
        _id: { $in: ids },
        portfolio: portfolio._id,
        parentBuilding: null,
      });
      if (owned !== ids.length) {
        return sendError(
          res,
          "One or more buildings do not belong to this portfolio",
          400,
        );
      }
    }

    // ── Audit trail ──
    const prevForm = portfolio.formData || {};
    const changes = [];
    const track = (field, oldValue, newValue) => {
      if (JSON.stringify(oldValue ?? "") !== JSON.stringify(newValue ?? "")) {
        changes.push({ field, oldValue, newValue });
      }
    };
    track("portfolioName", portfolio.portfolioName, portfolioName);
    track(
      "portfolioAbbreviation",
      portfolio.portfolioAbbreviation,
      portfolioAbbreviation,
    );
    track(
      "managementStartDate",
      prevForm.managementStartDate,
      managementStartDate,
    );
    if (repairs) {
      track("repairsMaintenance", prevForm.repairsMaintenance, repairs.value);
    }

    // ── Apply ──
    portfolio.portfolioName = portfolioName;
    portfolio.portfolioAbbreviation = portfolioAbbreviation;
    portfolio.formData = {
      ...prevForm,
      // createPortfolio stores these inside formData too — keep them in sync
      portfolioName,
      portfolioAbbreviation,
      managementStartDate,
      ...(repairs && { repairsMaintenance: repairs.value }),
    };
    portfolio.markModified("formData");

    await session.withTransaction(async () => {
      await portfolio.save({ session });
      if (buildingOps.length) {
        await Building.bulkWrite(buildingOps, { session, ordered: true });
      }
    });

    // Audit must never turn a committed save into an error response
    if (changes.length || buildingOps.length) {
      try {
        await AuditService.logActivity({
          entityType: "portfolio",
          entityId: portfolio._id,
          action: "updated",
          actionDetails: `Portfolio ${portfolioAbbreviation} updated${
            buildingOps.length ? ` (${buildingOps.length} building(s))` : ""
          }`,
          changes,
          performedBy: req.user._id,
          ipAddress: req.ip,
          userAgent: req.get("User-Agent"),
        });
      } catch (auditErr) {
        console.error("Portfolio summary audit log failed:", auditErr);
      }
    }

    return sendSuccess(res, "Portfolio updated successfully", {
      portfolioId: portfolio._id,
      updatedBuildings: buildingOps.length,
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to update portfolio", 500);
  } finally {
    await session.endSession();
  }
};

// ========================= Add Owner =========================
// Add owners to portfolio
exports.addOwnersToPortfolio = async (req, res) => {
  try {
    const { portfolioId } = req.params;
    if (!mongoose.isValidObjectId(portfolioId)) {
      return sendError(res, "Invalid portfolio id", 400);
    }
    if (!(await isPortfolioInScope(req.user, portfolioId))) {
      return sendError(res, "Portfolio not found", 404);
    }

    const rawIds = Array.isArray(req.body?.ownerIds) ? req.body.ownerIds : [];
    const ownerIds = [...new Set(rawIds.map(String))];
    if (ownerIds.length === 0) {
      return sendError(res, "Owner IDs are required", 400);
    }
    if (ownerIds.length > 50) {
      return sendError(res, "Too many owners in one request", 400);
    }
    if (ownerIds.some((oid) => !mongoose.isValidObjectId(oid))) {
      return sendError(res, "One or more owner ids are invalid", 400);
    }

    const portfolio = await Portfolio.findById(portfolioId).select(
      "status portfolioAbbreviation owners",
    );
    if (!portfolio) return sendError(res, "Portfolio not found", 404);
    if (portfolio.status === "Deactivated") {
      return sendError(
        res,
        "Reactivate the portfolio before adding owners.",
        400,
      );
    }

    const validCount = await User.countDocuments({
      _id: { $in: ownerIds },
      role: "Owner",
    });
    if (validCount !== ownerIds.length) {
      return sendError(
        res,
        "One or more owners not found or invalid role",
        400,
      );
    }

    const alreadyAttached = new Set(portfolio.owners.map(String));
    const newIds = ownerIds.filter((oid) => !alreadyAttached.has(oid));

    const updated = await Portfolio.findByIdAndUpdate(
      portfolioId,
      { $addToSet: { owners: { $each: newIds } } },
      { new: true },
    ).populate(
      "owners",
      "preferredName firstName lastName email phone phoneNumber accountStatus",
    );

    notifyAttachedOwners(portfolio._id, newIds);

    if (newIds.length) {
      try {
        await AuditService.logActivity({
          entityType: "portfolio",
          entityId: portfolio._id,
          action: "updated",
          actionDetails: `${newIds.length} owner(s) attached to portfolio ${portfolio.portfolioAbbreviation}`,
          changes: [{ field: "owners", oldValue: null, newValue: newIds }],
          performedBy: req.user._id,
          ipAddress: req.ip,
          userAgent: req.get("User-Agent"),
        });
      } catch (auditErr) {
        console.error("Add owners audit log failed:", auditErr);
      }
    }

    return sendSuccess(
      res,
      newIds.length
        ? "Owners added. They'll receive an email to set up or access their Owner Portal."
        : "Selected owners are already attached",
      { portfolio: updated, addedCount: newIds.length },
    );
  } catch (err) {
    return sendError(res, err.message || "Failed to add owners", 500);
  }
};

// Resend owner portal invitation (new link; the previous one stops working)
const RESEND_COOLDOWN_MS = 2 * 60 * 1000;

exports.resendOwnerInvite = async (req, res) => {
  try {
    const { portfolioId, ownerId } = req.params;
    if (
      !mongoose.isValidObjectId(portfolioId) ||
      !mongoose.isValidObjectId(ownerId)
    ) {
      return sendError(res, "Invalid id", 400);
    }
    if (!(await isPortfolioInScope(req.user, portfolioId))) {
      return sendError(res, "Portfolio not found", 404);
    }

    const portfolio = await Portfolio.findOne({
      _id: portfolioId,
      owners: ownerId,
    })
      .select(
        "status portfolioName portfolioAbbreviation portfolioAccountNumber",
      )
      .lean();
    if (!portfolio) {
      return sendError(res, "This owner is not attached to the portfolio", 404);
    }
    if (portfolio.status === "Deactivated") {
      return sendError(
        res,
        "Reactivate the portfolio before sending invitations.",
        400,
      );
    }

    const owner = await User.findOne({ _id: ownerId, role: "Owner" })
      .select("email preferredName accountStatus isActive ownerInviteSentAt")
      .lean();
    if (!owner) return sendError(res, "Owner not found", 404);
    if (!owner.isActive) {
      return sendError(res, "This owner's account is deactivated.", 400);
    }
    if (owner.accountStatus !== "invited") {
      return sendError(
        res,
        "This owner has already set up their account.",
        409,
      );
    }
    if (
      owner.ownerInviteSentAt &&
      Date.now() - new Date(owner.ownerInviteSentAt).getTime() <
        RESEND_COOLDOWN_MS
    ) {
      return sendError(
        res,
        "An invitation was just sent. Please wait a couple of minutes.",
        429,
      );
    }

    await sendOwnerInvite({ owner, portfolio }); // awaited so a send failure is reported

    AuditService.logActivity({
      entityType: "portfolio",
      entityId: portfolio._id,
      action: "updated",
      actionDetails: `Owner invitation re-sent to ${owner.email} for ${portfolio.portfolioAbbreviation}`,
      changes: [],
      performedBy: req.user._id,
      ipAddress: req.ip,
      userAgent: req.get("User-Agent"),
    }).catch((e) => console.error("Resend invite audit failed:", e));

    return sendSuccess(res, `Invitation re-sent to ${owner.email}`);
  } catch (err) {
    return sendError(res, "Failed to resend invitation", 500);
  }
};

// Remove owner from portfolio
exports.removeOwnerFromPortfolio = async (req, res) => {
  try {
    const { portfolioId, ownerId } = req.params;

    if (!mongoose.isValidObjectId(portfolioId)) {
      return sendError(res, "Invalid portfolio id", 400);
    }
    if (!mongoose.isValidObjectId(ownerId)) {
      return sendError(res, "Invalid owner id", 400);
    }
    if (!(await isPortfolioInScope(req.user, portfolioId))) {
      return sendError(res, "Portfolio not found", 404);
    }

    const portfolio = await Portfolio.findByIdAndUpdate(
      portfolioId,
      { $pull: { owners: ownerId } },
      { new: true },
    ).populate("owners", "preferredName email");

    if (!portfolio) return sendError(res, "Portfolio not found", 404);

    // Owner left with portfolios but none Active; never fails the removal
    await invalidateSessionsForOwnersWithNoActivePortfolio([ownerId]).catch(
      () =>
        console.error(
          "Ending owner sessions failed after owner removal:",
          String(portfolio._id),
        ),
    );
    AuditService.logActivity({ entityType: "portfolio", entityId: portfolio._id, action: "updated", actionDetails: `Owner removed from portfolio ${portfolio.portfolioAbbreviation}`, changes: [{ field: "owners", oldValue: [ownerId], newValue: null }], portfolioId: portfolio._id, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Owner removed from portfolio", { portfolio });
  } catch (err) {
    return sendError(res, err.message || "Failed to remove owner", 500);
  }
};
