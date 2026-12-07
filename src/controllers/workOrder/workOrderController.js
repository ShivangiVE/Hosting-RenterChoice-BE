const mongoose = require("mongoose");
const { completeWorkOrder } = require("../../domain/workOrderState");
const Building = require("../../models/Building");
const InspectionRequest = require("../../models/InspectionRequest");
const Document = require("../../models/Notes&Documents/Document");
const Note = require("../../models/Notes&Documents/Note");
const NoteCategory = require("../../models/Notes&Documents/NoteCategory");
const Category = require("../../models/repairCategories");
const ServiceAgreement = require("../../models/ServiceAgreement");
const User = require("../../models/User");
const WODynamicStatus = require("../../models/WODynamicStatus");
const WorkOrder = require("../../models/WorkOrder");
const Counter = require("../../utils/Counter");
const { findDynamicStatus } = require("../../utils/dynamicStatus");
const {
  getNextSequence,
  PENDING_NUMBER,
  createWithSequence,
} = require("../../utils/sequence");
const { TYPE_MAP, normalize } = require("../../utils/inspectionType");
const { escapeRegex, toSearchRegex } = require("../../utils/stringUtils");
const { sendSuccess, sendError } = require("../../utils/response");
const { uploadFile } = require("../../utils/storageService");
const {
  WO_UPLOAD_FOLDER,
  SA_UPLOAD_FOLDER,
  stripAttachmentFields,
  prepareAttachmentCreate,
  prepareAttachmentUpdate,
  applyAttachmentCreate,
  applyAttachmentUpdate,
  finishAttachmentUpdate,
  deleteStoredFiles,
  withUploadCleanup,
  withNormalizedAttachments,
} = require("../../utils/repairAttachments");
const { getIO } = require("../../../socket");
const {
  createNotification,
  resolveNotificationsForEntity,
} = require("../../services/notificationService");
const clerkChatService = require("../../services/clerkChatService");
const { validateFutureOrTodayDate } = require("../../utils/dateValidator");
const {
  assertVendorAccepted,
  withVendorAttachmentAccess,
} = require("../../utils/vendorGuards");
const resolveTeamUserIds = require("../../utils/resolveTeamUserIds");
const {
  scheduleReminder,
  resolveReminders,
  cancelAllReminders,
} = require("../../services/notificationReminderService");
const {
  notifyInternalUsers,
} = require("../../services/internalNotificationService");
const { getFileType } = require("../../utils/fileType");
const { finalizeInvoice } = require("../../services/invoiceFinalizeService");
const {
  assignBillNumberIfMissing,
} = require("../../utils/generateAccountNumber");
const resolveCompanyVendorIds = require("../../utils/resolveCompanyVendorIds");
const buildCompanyScopeFilter = require("../../utils/buildCompanyScopeFilter");
const { findAssignableCompany } = require("../../utils/contactCardScope");
const {
  isBuildingInScope,
  getWorkOrderScope,
  getServiceAgreementScope,
  getInspectionScope,
  withScope,
  findWorkOrderInScope,
  findServiceAgreementInScope,
  findInspectionInScope,
  ensureRepairEntityAccess,
} = require("../../utils/repairScope");
const {
  buildVendorWorkOrderMatch,
  buildVendorServiceAgreementMatch,
} = require("./workOrderQueryBuilder");
const {
  cycleNumberToLetters,
  buildCycleAgreementNumber,
} = require("../../utils/serviceAgreementNumbering");
const { computeNextCycleDates } = require("../../utils/dateMath");
const {
  scheduleAcceptDeclineReminder,
  resolveAcceptDeclineReminder,
  scheduleTenantContactReminder,
  applyDynamicStatusChangeSideEffects,
  scheduleInvoiceVendorReminder,
  scheduleKeyReturnReminder,
} = require("../../services/workOrderReminderService");
const AuditService = require("../../services/auditService");
const { diffFields, WO_AUDIT_FIELDS, SA_AUDIT_FIELDS, IR_AUDIT_FIELDS } = require("../../services/audit/diffFields");
const { UNIT_LEVEL_ASSIGNMENT } = require("../../config/featureFlags");
const {
  resolveAssignableBuilding,
  resolveUnitAssignment,
  buildBuildingOrUnitMatch,
} = require("../../utils/buildingScope");

// Unit display data (additive `unit` field; null for building-level records)
const UNIT_SELECT = "unitNumber buildingAbbreviation formData.address";
const UNIT_POPULATE = { path: "unit", select: UNIT_SELECT };
// Vendor views also need the unit's key / lock code (see applyUnitKeyAccess)
const VENDOR_UNIT_POPULATE = {
  path: "unit",
  select: `${UNIT_SELECT} formData.keyNumber formData.lockCode`,
};

const hasValue = (v) => v !== undefined && v !== null && String(v).trim() !== "";

/**
 * Vendor key / lock for a unit-level WO: the unit's keyNumber / lockCode
 * replace the parent's in `building.formData`, each falling back to the
 * parent's value when the unit's is empty. Building-level WOs (no populated
 * unit) are returned untouched. Takes a plain object; copies `building`
 * instead of mutating it (populate may share one object between rows).
 */
const applyUnitKeyAccess = (wo) => {
  const unitForm = wo?.unit?.formData;
  const buildingForm = wo?.building?.formData;
  if (!unitForm || !buildingForm) return wo;

  const overrides = {};
  ["keyNumber", "lockCode"].forEach((key) => {
    if (hasValue(unitForm[key])) overrides[key] = unitForm[key];
  });
  if (!Object.keys(overrides).length) return wo;

  return {
    ...wo,
    building: {
      ...wo.building,
      formData: { ...buildingForm, ...overrides },
    },
  };
};

/**
 * Company assignment guard: the company must be a valid id, active and in the
 * caller's team scope (Admin unscoped). Sends 400/404 and returns false otherwise.
 */
const ensureAssignableCompany = async (req, res, companyId) => {
  if (!mongoose.isValidObjectId(companyId)) {
    sendError(res, "Invalid company id", 400);
    return false;
  }
  const company = await findAssignableCompany(req.user, companyId);
  if (!company) {
    sendError(res, "Company not found", 404);
    return false;
  }
  return true;
};

/** Direct-vendor guard: must be an active User with role "Vendor". */
const isValidVendorUser = async (vendorId) => {
  if (!mongoose.isValidObjectId(vendorId)) return false;
  const exists = await User.exists({
    _id: vendorId,
    role: "Vendor",
    isActive: true,
  });
  return Boolean(exists);
};

/**
 * Record-level team scope guard (internal users; Admin unscoped).
 * Invalid id → 400, missing or out of scope → 404. Sends the error and
 * returns false; run it before any side effect. `legacyShape` keeps the
 * { success, message } body used by the close handlers.
 */
const ensureInScope = async (req, res, [finder, entity], id, legacyShape) => {
  const fail = (message, code) =>
    legacyShape
      ? res.status(code).json({ success: false, message })
      : sendError(res, message, code);
  if (!mongoose.isValidObjectId(id)) {
    fail(`Invalid ${entity.toLowerCase()} id`, 400);
    return false;
  }
  if (!(await finder(req, id, "_id"))) {
    fail(`${entity} not found`, 404);
    return false;
  }
  return true;
};
const WO_GUARD = [findWorkOrderInScope, "Work order"];
const SA_GUARD = [findServiceAgreementInScope, "Service agreement"];
const IR_GUARD = [findInspectionInScope, "Inspection request"];

/** First Mongoose validation message, for a clean 400 response. */
const firstValidationMessage = (err) =>
  Object.values(err?.errors || {})[0]?.message ||
  "Please fill in all required fields.";

const resolveCategoryName = async (categoryValue) => {
  if (!categoryValue) return categoryValue;
  if (mongoose.Types.ObjectId.isValid(categoryValue)) {
    const categoryDoc = await Category.findById(categoryValue).select("name");
    return categoryDoc ? categoryDoc.name : categoryValue;
  }
  return categoryValue;
};

const toNullableEnum = (value) =>
  value === undefined
    ? undefined
    : value === null ||
        value === "" ||
        value === "null" ||
        value === "undefined"
      ? null
      : value;

/**
 * Create path — building + optional unit for a WO / SA / IR.
 * Flag OFF: no checks at all (today's behaviour), unit is never stored.
 * Flag ON:  building (when sent) must be valid / exist / be in scope; a
 *           non-empty unit is validated with resolveUnitAssignment.
 * Returns { ok: true, unit } or { ok: false, status, message }. No side effects.
 */
const resolveCreateLocation = async (req, building, rawUnit) => {
  if (!UNIT_LEVEL_ASSIGNMENT) return { ok: true, unit: null };

  // Missing building is left to the schema's own "required" message
  if (building) {
    const buildingCheck = await resolveAssignableBuilding(req, building);
    if (!buildingCheck.ok) return buildingCheck;
  }

  const unit = toNullableEnum(rawUnit);
  if (unit == null) return { ok: true, unit: null };
  if (!building) {
    return { ok: false, status: 400, message: "Please select a building" };
  }

  const unitCheck = await resolveUnitAssignment(req, building, unit);
  return unitCheck.ok ? { ok: true, unit: unitCheck.unitId } : unitCheck;
};

/**
 * Update path — normalises `building` / `unit` in `updateData` (mutated)
 * against the current record. Run before any side effect.
 * Flag OFF: `unit` is stripped; `building` handled exactly as today.
 * Flag ON:
 *   building changed     → validated; unit cleared unless a valid unit for
 *                          the new building is sent
 *   unit "" / "null"     → cleared
 *   unit sent            → validated against the (new or current) building
 * Returns { ok: true } or { ok: false, status, message }.
 */
const applyLocationUpdate = async (req, updateData, current) => {
  if (!UNIT_LEVEL_ASSIGNMENT) {
    delete updateData.unit;
    return { ok: true };
  }

  const has = (key) => Object.prototype.hasOwnProperty.call(updateData, key);
  const currentBuilding = current.building ? String(current.building) : "";
  const nextBuilding = has("building")
    ? String(updateData.building ?? "")
    : currentBuilding;
  const buildingChanged = has("building") && nextBuilding !== currentBuilding;

  if (buildingChanged) {
    const buildingCheck = await resolveAssignableBuilding(req, nextBuilding);
    if (!buildingCheck.ok) return buildingCheck;
  }

  if (has("unit")) {
    const unit = toNullableEnum(updateData.unit);
    if (unit == null) {
      updateData.unit = null;
    } else {
      const unitCheck = await resolveUnitAssignment(req, nextBuilding, unit);
      if (!unitCheck.ok) return unitCheck;
      updateData.unit = unitCheck.unitId;
    }
  } else if (buildingChanged) {
    updateData.unit = null;
  }

  return { ok: true };
};

// Peek next sequence number without incrementing
exports.getNextCounterValue = async (req, res) => {
  try {
    const { type } = req.params; // e.g., "workOrder", "inspection", "serviceAgreement"

    const counter = await Counter.findById(type);

    // If counter doesn't exist yet, start from 1
    const sequenceValue = counter ? counter.sequence_value : 0;

    // NEXT number should be current + 1
    const nextNumber = sequenceValue + 1;

    return sendSuccess(res, "Counter fetched successfully", {
      type,
      nextNumber,
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch counter", 500);
  }
};

// Helper to add months to a date
const addMonths = (date, months) => {
  const d = new Date(date);
  d.setMonth(d.getMonth() + months);
  return d;
};

const DEFAULT_LIMIT = 15;

// Create Work Order
exports.createWorkOrder = withUploadCleanup(async (req, res) => {
  try {
    // Attachments: count, size and content checks before anything else
    const attachmentPlan = await prepareAttachmentCreate(req);
    if (attachmentPlan.error) return sendError(res, attachmentPlan.error, 400);

    const {
      workOrderType,
      category,
      building,
      description,
      vendor,
      company,
      keyIssued,
      dueDate,
    } = req.body;

    const defaultStatus = await WODynamicStatus.findOne({ isDefault: true });
    if (!defaultStatus) {
      return sendError(
        res,
        "No default dynamic status set. Please configure one.",
        400,
      );
    }
    if (dueDate) validateFutureOrTodayDate(dueDate, "Due date");

    const normalizeStatus = (status) => {
      if (!status) return "open";
      const s = status.toLowerCase();
      return s === "closed" ? "closed" : "open";
    };

    // ── Resolve assignment: direct vendor > company pool > unassigned ──
    let assignmentType = "unassigned";
    let vendorResponses = [];
    let resolvedVendor = null;

    if (vendor) {
      if (!(await isValidVendorUser(vendor))) {
        return sendError(res, "Invalid vendor", 400);
      }
      assignmentType = "direct";
      resolvedVendor = vendor;
    } else if (company) {
      if (!(await ensureAssignableCompany(req, res, company))) return;

      assignmentType = "company";
      const vendorIds = await resolveCompanyVendorIds(company);

      if (vendorIds.length === 0) {
        return sendError(
          res,
          "This company has no active vendor users to assign",
          400,
        );
      }

      vendorResponses = vendorIds.map((userId) => ({
        user: userId,
        response: "pending",
      }));
    }

    // Building / unit (flag OFF → no checks, unit never stored)
    const location = await resolveCreateLocation(req, building, req.body.unit);
    if (!location.ok) return sendError(res, location.message, location.status);

    // Number is taken only after everything above passed and the WO is valid
    const workOrder = await createWithSequence(
      WorkOrder,
      {
        workOrderNumber: PENDING_NUMBER,
        workOrderType,
        category,
        building,
        unit: location.unit,
        description,
        assignmentType,
        assignedCompany: assignmentType === "company" ? company : undefined,
        vendor: resolvedVendor,
        vendorResponses,
        keyIssued: keyIssued || false,
        dueDate,
        fileUrl: null,
        status: normalizeStatus(req.body.status),
        dynamicStatus: defaultStatus._id,
        createdBy: req.user._id,
      },
      {
        sequenceName: "workOrder",
        // Upload only once the work order is valid (no orphan files)
        afterValidate: async (doc) => {
          await applyAttachmentCreate(
            req,
            doc,
            attachmentPlan.files,
            WO_UPLOAD_FOLDER,
          );
        },
        assignNumber: (doc, seq) => {
          doc.workOrderNumber = `WO #${seq.toString().padStart(4, "0")}`;
        },
      },
    );
    // Saved: keep this first — later failures must never delete its files
    req.repairUploadsCommitted = true;
    AuditService.logActivity({ entityType: "work_order", entityId: workOrder._id, action: "created", actionDetails: `Work order ${workOrder.workOrderNumber} created (${workOrder.category}${assignmentType === "unassigned" ? ", unassigned" : ""})`, buildingId: workOrder.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    sendSuccess(res, "Work order created successfully", { workOrder }, 201);

    // ── Notify AFTER response ────────────────────────────────────────
    if (assignmentType === "direct" && vendor) {
      await notifyVendorAssigned(workOrder, [vendor]);
    } else if (assignmentType === "company") {
      const vendorIds = vendorResponses.map((v) => v.user);
      await notifyVendorAssigned(workOrder, vendorIds);
    }
    // assignmentType === "unassigned" → no notification, nothing to do
  } catch (err) {
    if (err.name === "ValidationError") {
      return sendError(res, firstValidationMessage(err), 400);
    }
    return sendError(res, err.message || "Failed to create work order", 500);
  }
});

// Shared fan-out notifier
async function notifyVendorAssigned(workOrder, vendorIds) {
  await Promise.all(
    vendorIds.map((vendorId) =>
      createNotification({
        user: vendorId,
        role: "Vendor",
        type: "WORK_ORDER_ASSIGNED",
        title: "New Work Order Available",
        message: `A new work order (${workOrder.workOrderNumber}) is available. Please Accept or Decline.`,
        entityType: "WorkOrder",
        entityId: workOrder._id,
      }),
    ),
  );

  const io = getIO();
  vendorIds.forEach((vendorId) => {
    io.to(`user:${vendorId.toString()}`).emit("vendor:new-work-order", {
      workOrderId: workOrder._id,
      workOrderNumber: workOrder.workOrderNumber,
    });
  });

  // ── REMINDER ENGINE: every 24h for 2 business days until they respond ──
  await Promise.all(
    vendorIds.map((vendorId) =>
      scheduleAcceptDeclineReminder(workOrder, vendorId),
    ),
  );
}

// Get all work orders
exports.getWorkOrders = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const allowedUserIds = await resolveTeamUserIds(req.user);

    let filter = {};

    if (allowedUserIds !== null) {
      // Owner requests belong to the team that manages the building
      const teamBuildingIds = await Building.find({
        createdBy: { $in: allowedUserIds },
      }).distinct("_id");

      filter.$or = [
        { createdBy: { $in: allowedUserIds } }, // created by team
        { assignedTo: { $in: allowedUserIds } }, // assigned to team
        { source: "owner", building: { $in: teamBuildingIds } }, // owner requests on team buildings
      ];
    }

    const {
      status,
      dynamicStatus,
      category,
      company,
      vendor,
      building,
      city,
      portfolio,
      tenancy,
      search,
    } = req.query;

    // Role-based filtering example (optional)
    // if (req.user && req.user.role === "SomeRole") {
    //   filter.createdBy = req.user._id;
    // }

    // Status filter
    if (status && status !== "All") filter.status = status;

    // Dynamic status filter by ID or name
    if (dynamicStatus && dynamicStatus !== "All") {
      const statusObj = await WODynamicStatus.findOne({
        $or: [{ _id: dynamicStatus }, { name: toSearchRegex(dynamicStatus) }],
      });
      if (statusObj) filter.dynamicStatus = statusObj._id;
    }

    // Category filter
    if (category && category !== "All") filter.category = category;

    // Owner requests waiting for approval
    if (
      ["pending_review", "approved", "rejected", "cancelled"].includes(
        req.query.reviewStatus,
      )
    ) {
      filter.reviewStatus = req.query.reviewStatus;
    }

    if (company && company !== "All") {
      const companyScope = await buildCompanyScopeFilter(company);
      filter.$and = (filter.$and || []).concat(companyScope);
    } else if (vendor && vendor !== "All") {
      filter.vendor = vendor;
    }

    // Vendor filter
    if (vendor && vendor !== "All") filter.vendor = vendor;

    // Building filter
    if (building && building !== "All") filter.building = building;

    // Due Date filter
    if (req.query.dueDate && req.query.dueDate !== "All") {
      const start = new Date(req.query.dueDate);
      const end = new Date(req.query.dueDate);
      end.setHours(23, 59, 59, 999);

      filter.dueDate = { $gte: start, $lte: end };
    }

    // Portfolio filter (filter by building references)
    if (portfolio && portfolio !== "All") {
      const buildingIdsByPortfolio = await Building.find({
        portfolio: portfolio,
      }).distinct("_id");

      filter.building = filter.building
        ? {
            $in: buildingIdsByPortfolio.filter(
              (id) => id.toString() === filter.building.toString(),
            ),
          }
        : { $in: buildingIdsByPortfolio };
    }

    // City filter
    if (city && city !== "All") {
      const buildingIdsByCity = await Building.find({
        "formData.city": toSearchRegex(city),
      }).distinct("_id");

      if (filter.building && filter.building.$in) {
        // intersect with existing building filter
        filter.building.$in = filter.building.$in.filter((id) =>
          buildingIdsByCity.includes(id),
        );
      } else if (filter.building) {
        filter.building = buildingIdsByCity.includes(filter.building)
          ? filter.building
          : null;
      } else {
        filter.building = { $in: buildingIdsByCity };
      }
    }

    // Tenancy filter
    if (tenancy && tenancy !== "All") filter.tenant = tenancy;

    // Global search
    if (search && search.trim() !== "") {
      const regex = toSearchRegex(search);

      const buildingIds = await Building.find({
        $or: [
          { "formData.address": regex },
          { "formData.fullAddress": regex },
          { buildingAbbreviation: regex },
        ],
      }).distinct("_id");

      const searchConditions = [
        { workOrderNumber: regex },
        { description: regex },
        { building: { $in: buildingIds } },
      ];

      // Search must narrow, never widen, the team scope: AND it with the
      // team $or instead of appending to it
      filter.$and = (filter.$and || []).concat({ $or: searchConditions });
    }

    // Fetch work orders with pagination
    const workOrders = await WorkOrder.find(filter)
      .populate(UNIT_POPULATE)
      .populate({
        path: "building",
        select:
          "buildingAbbreviation formData.city formData.address formData.fullAddress portfolio",
        populate: {
          path: "portfolio",
          select: "portfolioAbbreviation formData.name",
        },
      })
      .populate({
        path: "vendor",
        select: "technicianName email company",
        populate: { path: "company", select: "companyName" },
      })
      .populate("assignedCompany", "companyName")
      .populate("category", "name")
      .populate("createdBy", "preferredName email")
      .populate("dynamicStatus", "name description isDefault")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const total = await WorkOrder.countDocuments(filter);

    return sendSuccess(res, "Work orders fetched successfully", {
      workOrders: workOrders.map(withNormalizedAttachments),
      pagination: { current: page, pages: Math.ceil(total / limit), total },
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch work orders", 500);
  }
};

// Get Vendor Assigned Work Orders
exports.getVendorWorkOrders = async (req, res) => {
  try {
    const vendorId = req.user._id;

    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const {
      tab,
      category,
      search,
      dynamicStatus,
      dueDate,
      sortBy,
      sortOrder = "asc",
    } = req.query;

    let filter = {
      $or: [
        { vendor: vendorId },
        {
          vendorResponses: {
            $elemMatch: { user: vendorId, response: "pending" },
          },
        }, // company invite awaiting my response
      ],
    };

    if (req.query.vendorResponse === "pending") {
      filter.vendorResponse = "pending";
      filter.status = "open";
    }

    //  TAB LOGIC
    if (!req.query.vendorResponse) {
      if (tab === "Pending") {
        const excluded = await WODynamicStatus.find({
          name: { $in: ["Completed", "Declined"] },
        }).distinct("_id");

        filter.status = "open";
        filter.vendorResponse = "accepted";

        if (excluded.length > 0) {
          filter.dynamicStatus = { $nin: excluded };
        }
      } else if (tab === "Completed") {
        const completedStatus = await WODynamicStatus.findOne({
          name: "Completed",
        });

        // Keep the vendor's own $or (vendor = self / invited) and AND the
        // closed-or-completed condition with it — never replace it
        filter.$and = [
          {
            $or: [
              { status: "closed" },
              completedStatus ? { dynamicStatus: completedStatus._id } : null,
            ].filter(Boolean),
          },
        ];
      } else if (tab === "Declined") {
        const declinedStatus = await WODynamicStatus.findOne({
          name: "Declined",
        });

        if (!declinedStatus) {
          return sendSuccess(res, "Vendor work orders fetched", {
            workOrders: [],
            pagination: { current: 1, pages: 0, total: 0 },
          });
        }

        filter.dynamicStatus = declinedStatus._id;
      }
    }
    // ADDITIONAL FILTERS (Refinement only — never override tab)
    // Category filter
    if (category && category !== "All") {
      filter.category = category;
    }

    // Dynamic Status filter
    if (dynamicStatus && dynamicStatus !== "All") {
      // SPECIAL CASE: Closed (Primary Status)
      if (dynamicStatus === "primary-closed") {
        if (tab === "Completed") {
          filter.status = "closed"; // Primary status match
          delete filter.dynamicStatus; // Ensure no conflict
        } else {
          return sendSuccess(res, "Vendor work orders fetched", {
            workOrders: [],
            pagination: { current: 1, pages: 0, total: 0 },
          });
        }
      } else {
        // Existing logic for dynamic statuses
        const dyn = await findDynamicStatus(dynamicStatus);

        if (!dyn) {
          return sendSuccess(res, "Vendor work orders fetched", {
            workOrders: [],
            pagination: { current: 1, pages: 0, total: 0 },
          });
        }

        if (tab === "Pending") {
          const forbidden = ["Completed", "Declined"];
          if (forbidden.includes(dyn.name)) {
            return sendSuccess(res, "Vendor work orders fetched", {
              workOrders: [],
              pagination: { current: 1, pages: 0, total: 0 },
            });
          }

          filter.dynamicStatus = dyn._id;
        } else if (tab === "Completed") {
          if (dyn.name !== "Completed") {
            return sendSuccess(res, "Vendor work orders fetched", {
              workOrders: [],
              pagination: { current: 1, pages: 0, total: 0 },
            });
          }
        } else if (tab === "Declined") {
          if (dyn.name !== "Declined") {
            return sendSuccess(res, "Vendor work orders fetched", {
              workOrders: [],
              pagination: { current: 1, pages: 0, total: 0 },
            });
          }
        } else {
          filter.dynamicStatus = dyn._id;
        }
      }
    }

    //  DUE DATE FILTER
    if (dueDate && dueDate !== "All") {
      const start = new Date(dueDate);
      const end = new Date(dueDate);
      start.setHours(0, 0, 0, 0);
      end.setHours(23, 59, 59, 999);
      filter.dueDate = { $gte: start, $lte: end };
    }

    //  Completed DATE FILTER
    if (req.query.completedDate && req.query.completedDate !== "All") {
      const start = new Date(req.query.completedDate);
      const end = new Date(req.query.completedDate);
      start.setHours(0, 0, 0, 0);
      end.setHours(23, 59, 59, 999);

      filter.completeDate = { $gte: start, $lte: end };
    }

    // DECLINED DATE FILTER
    // if (req.query.declinedDate && req.query.declinedDate !== "All") {
    //   const start = new Date(req.query.declinedDate);
    //   const end = new Date(req.query.declinedDate);
    //   start.setHours(0, 0, 0, 0);
    //   end.setHours(23, 59, 59, 999);

    //   filter.declinedDate = { $gte: start, $lte: end };
    // }

    // DECLINED DATE RANGE FILTER
    const declinedStartDate = req.query.declinedStartDate;
    const declinedEndDate = req.query.declinedEndDate;

    if (declinedStartDate || declinedEndDate) {
      filter.declinedDate = {};

      // Start date → beginning of the selected day
      if (declinedStartDate) {
        const start = new Date(declinedStartDate);
        start.setHours(0, 0, 0, 0);
        filter.declinedDate.$gte = start;
      }

      // End date → end of the selected day
      if (declinedEndDate) {
        const end = new Date(declinedEndDate);
        end.setHours(23, 59, 59, 999);
        filter.declinedDate.$lte = end;
      }
    }

    //  SEARCH FILTER
    if (search && search.trim() !== "") {
      const regex = toSearchRegex(search);

      const buildingIds = await Building.find({
        $or: [
          { "formData.address": regex },
          { "formData.fullAddress": regex },
          { buildingAbbreviation: regex },
        ],
      }).distinct("_id");

      if (buildingIds.length === 0) {
        return sendSuccess(res, "Vendor work orders fetched", {
          workOrders: [],
          pagination: { current: 1, pages: 0, total: 0 },
        });
      }

      filter.building = { $in: buildingIds };
    }

    // SORTING LOGIC
    let sortQuery = {};

    if (sortBy) {
      const map = {
        workStatus: "dynamicStatus",
        dueDate: "dueDate",
        completedDate: "completeDate",
        declinedDate: "updatedAt",
      };

      sortQuery[map[sortBy] || sortBy] = sortOrder === "asc" ? 1 : -1;
    } else {
      sortQuery = { createdAt: -1 };
    }

    // QUERY EXECUTION
    const workOrders = await WorkOrder.find(filter)
      .populate(
        "building",
        "formData.address formData.fullAddress formData.city formData.keyNumber formData.lockCode buildingAbbreviation status",
      )
      .populate(VENDOR_UNIT_POPULATE)
      .populate("category", "name")
      .populate("dynamicStatus", "name")
      .sort(sortQuery)
      .skip(skip)
      .limit(limit);

    const total = await WorkOrder.countDocuments(filter);

    if (req.query.vendorResponse === "pending") {
      await WorkOrder.updateMany(
        {
          "vendorResponses.user": vendorId,
          "vendorResponses.response": "pending",
          "vendorResponses.seenAt": null,
        },
        {
          $set: { "vendorResponses.$[elem].seenAt": new Date() },
        },
        {
          arrayFilters: [{ "elem.user": vendorId, "elem.response": "pending" }],
        },
      );
    }

    const formatted = workOrders.map((wo) => {
      const dyn = wo.dynamicStatus?.name || "";

      const canEdit =
        wo.status === "open" && !["Completed", "Declined"].includes(dyn);

      return {
        ...withVendorAttachmentAccess(
          req.user,
          applyUnitKeyAccess(wo.toObject()),
          "workOrder",
        ),
        canEditStatus: canEdit,
      };
    });

    return sendSuccess(res, "Vendor work orders fetched", {
      workOrders: formatted,
      pagination: {
        current: page,
        pages: Math.ceil(total / limit),
        total,
      },
    });
  } catch (err) {
    console.error("Error in getVendorWorkOrders:", err);
    return sendError(res, err.message || "Failed to fetch vendor work orders");
  }
};

exports.getVendorEntities = async (req, res) => {
  try {
    const vendorId = req.user._id;
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;
    const skip = (page - 1) * limit;
    const { sortBy, sortOrder, tab } = req.query;

    const woMatch = await buildVendorWorkOrderMatch(vendorId, req.query);
    const saMatch = await buildVendorServiceAgreementMatch(vendorId, req.query);

    const woBranch = woMatch
      ? [
          { $match: woMatch },
          {
            $addFields: {
              entityType: "WorkOrder",
              sortCreatedAt: "$createdAt",
              sortDueDate: "$dueDate",
              sortCompletedDate: "$completeDate",
              sortAcceptedAt: "$acceptedAt",
            },
          },
        ]
      : [{ $match: { _id: null } }];

    const saBranch = saMatch
      ? [
          { $match: saMatch },
          {
            $addFields: {
              entityType: "ServiceAgreement",
              sortCreatedAt: "$createdAt",
              sortDueDate: "$startDate",
              sortCompletedDate: "$closedAt",
              sortAcceptedAt: "$acceptedAt",
            },
          },
        ]
      : [{ $match: { _id: null } }];

    const sortFieldMap = {
      dueDate: "sortDueDate",
      completedDate: "sortCompletedDate",
      declinedDate: "declinedDate",
      workStatus: "sortCreatedAt",
    };

    const TAB_DEFAULT_SORT = {
      // Pending: { field: "sortDueDate", order: "asc" }, // sort as per due date
      Pending: { field: "sortAcceptedAt", order: "desc" },
      Completed: { field: "sortCompletedDate", order: "desc" },
      Declined: { field: "declinedDate", order: "desc" },
    };
    const defaultSort = TAB_DEFAULT_SORT[tab] || {
      field: "sortCreatedAt",
      order: "desc",
    };

    const sortField = sortBy
      ? sortFieldMap[sortBy] || "sortCreatedAt"
      : defaultSort.field;
    const sortDir = sortBy
      ? sortOrder === "asc"
        ? 1
        : -1
      : defaultSort.order === "asc"
        ? 1
        : -1;

    const pipeline = [
      ...woBranch,
      {
        $unionWith: {
          coll: "serviceagreements",
          pipeline: saBranch,
        },
      },
      { $sort: { [sortField]: sortDir, createdAt: -1 } },
      {
        $facet: {
          data: [{ $skip: skip }, { $limit: limit }],
          totalCount: [{ $count: "count" }],
        },
      },
    ];

    const [result] = await WorkOrder.aggregate(pipeline);
    const rawEntities = result?.data || [];
    const total = result?.totalCount?.[0]?.count || 0;

    const populated = await WorkOrder.populate(rawEntities, [
      {
        path: "building",
        select:
          "formData.address formData.fullAddress formData.city formData.buildingName formData.keyNumber formData.lockCode buildingAbbreviation status",
      },
      VENDOR_UNIT_POPULATE,
      { path: "dynamicStatus", select: "name" },
    ]);
    // WO category is stored as a Category id string — resolve to its name (SA rows already store the name)
    const woCategoryIds = [...new Set(populated.filter((e) => e.entityType === "WorkOrder" && mongoose.Types.ObjectId.isValid(e.category)).map((e) => String(e.category)))];
    const categoryNameById = new Map(woCategoryIds.length ? (await Category.find({ _id: { $in: woCategoryIds } }).select("name").lean()).map((c) => [String(c._id), c.name]) : []);

    if (req.query.vendorResponse === "pending") {
      await Promise.all([
        WorkOrder.updateMany(
          {
            "vendorResponses.user": vendorId,
            "vendorResponses.response": "pending",
            "vendorResponses.seenAt": null,
          },
          { $set: { "vendorResponses.$[elem].seenAt": new Date() } },
          {
            arrayFilters: [
              { "elem.user": vendorId, "elem.response": "pending" },
            ],
          },
        ),
        ServiceAgreement.updateMany(
          {
            "vendorResponses.user": vendorId,
            "vendorResponses.response": "pending",
            "vendorResponses.seenAt": null,
          },
          { $set: { "vendorResponses.$[elem].seenAt": new Date() } },
          {
            arrayFilters: [
              { "elem.user": vendorId, "elem.response": "pending" },
            ],
          },
        ),
      ]);
    }

    const formatted = populated.map((entity) => {
      if (entity.entityType !== "WorkOrder") {
        return withVendorAttachmentAccess(req.user, entity, "serviceAgreement");
      }
      const dyn = entity.dynamicStatus?.name || "";
      const canEditStatus =
        entity.status === "open" && !["Completed", "Declined"].includes(dyn);
      return { ...withVendorAttachmentAccess(req.user, applyUnitKeyAccess(entity), "workOrder"), category: categoryNameById.get(String(entity.category)) || entity.category, canEditStatus };
    });

    return sendSuccess(res, "Vendor entities fetched", {
      entities: formatted,
      pagination: { current: page, pages: Math.ceil(total / limit), total },
    });
  } catch (err) {
    console.error("Error in getVendorEntities:", err);
    return sendError(
      res,
      err.message || "Failed to fetch vendor entities",
      500,
    );
  }
};

// Get Work Orders by Building
exports.getWorkOrdersByBuilding = async (req, res) => {
  try {
    const {
      buildingId,
      page = 1,
      limit = 10,
      status,
      company,
      vendor,
      category,
      workOrderType,
      dueDate,
      dynamicStatus,
    } = req.query;

    if (!buildingId) {
      return sendError(res, "Building ID is required", 400);
    }
    if (!mongoose.isValidObjectId(buildingId)) {
      return sendError(res, "Invalid building id", 400);
    }
    if (!(await isBuildingInScope(req.user, buildingId))) {
      return sendError(res, "Building not found", 404);
    }

    const hasCompanyFilter = company && company !== "All";
    if (hasCompanyFilter && !mongoose.isValidObjectId(company)) {
      return sendError(res, "Invalid company id", 400);
    }

    const skip = (page - 1) * limit;
    // Parent → { building: id } (unchanged); unit → unit OR legacy building match
    const filter = await buildBuildingOrUnitMatch(buildingId);

    // Status (primary: open/closed)
    if (status && status !== "All") {
      filter.status = status;
    }

    // Dynamic status (by ID)
    if (dynamicStatus && dynamicStatus !== "All") {
      const statusObj = await WODynamicStatus.findOne({
        $or: [
          {
            _id: mongoose.Types.ObjectId.isValid(dynamicStatus)
              ? dynamicStatus
              : null,
          },
          { name: toSearchRegex(dynamicStatus) },
        ].filter(Boolean),
      });
      if (statusObj) filter.dynamicStatus = statusObj._id;
    }

    // Company (pool or a vendor of the company); vendor kept as fallback
    if (hasCompanyFilter) {
      const companyScope = await buildCompanyScopeFilter(company);
      filter.$and = (filter.$and || []).concat(companyScope);
    } else if (vendor && vendor !== "All") {
      filter.vendor = vendor;
    }

    // Category
    if (category && category !== "All") filter.category = category;

    // Work Order Type
    if (workOrderType && workOrderType !== "All")
      filter.workOrderType = workOrderType;

    // Due Date (exact day range)
    if (dueDate && dueDate !== "All") {
      const start = new Date(dueDate);
      const end = new Date(dueDate);
      start.setHours(0, 0, 0, 0);
      end.setHours(23, 59, 59, 999);
      filter.dueDate = { $gte: start, $lte: end };
    }

    // Fetch work orders
    const [workOrders, total] = await Promise.all([
      WorkOrder.find(filter)
        .populate(UNIT_POPULATE)
        .populate({
          path: "building",
          select:
            "buildingAbbreviation formData.city formData.address formData.fullAddress portfolio",
          populate: {
            path: "portfolio",
            select: "portfolioAbbreviation formData.name",
          },
        })
        .populate("vendor", "companyName technicianName")
        .populate("category", "name")
        .populate("createdBy", "preferredName email")
        .populate("dynamicStatus", "name description isDefault")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit)),
      WorkOrder.countDocuments(filter),
    ]);

    return sendSuccess(res, "Work orders fetched successfully", {
      workOrders: workOrders.map(withNormalizedAttachments),
      total,
      page: parseInt(page),
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch work orders by building",
      500,
    );
  }
};

// Get single work order
exports.getWorkOrder = async (req, res) => {
  try {
    const { id } = req.params;

    // Internal users: team scope (vendors keep their own check below)
    if (
      req.user.role !== "Vendor" &&
      !(await ensureInScope(req, res, WO_GUARD, id))
    )
      return;

    const workOrder = await WorkOrder.findById(id)
      .populate({
        path: "building",
        select:
          "buildingAbbreviation formData.address formData.city formData.buildingName formData.keyNumber formData.lockCode portfolio status",
        populate: {
          path: "portfolio",
          select: "portfolioAbbreviation formData.name",
        },
      })
      // Vendors also get the unit's key / lock (applyUnitKeyAccess below)
      .populate(
        req.user.role === "Vendor" ? VENDOR_UNIT_POPULATE : UNIT_POPULATE,
      )
      .populate({
        path: "vendor",
        select: "technicianName email company",
        populate: { path: "company", select: "companyName" },
      })
      .populate("assignedCompany", "companyName")
      .populate("createdBy", "preferredName email")
      .populate("dynamicStatus", "name description isDefault")
      .populate("assignedTo", "preferredName email");

    if (!workOrder) return sendError(res, "Work order not found", 404);

    // Vendors: only work orders offered/assigned to them (same rule as
    // getServiceAgreementById: direct vendor or invited), or pooled to their
    // company. Anything else looks like it doesn't exist.
    if (req.user.role === "Vendor") {
      const vendorId = req.user._id.toString();
      const isDirectVendor = workOrder.vendor?._id?.toString() === vendorId;
      const isInvitedVendor = workOrder.vendorResponses?.some(
        (r) => r.user?.toString() === vendorId,
      );
      const isCompanyVendor =
        Boolean(req.user.company) &&
        workOrder.assignedCompany?._id?.toString() ===
          req.user.company.toString();
      if (!isDirectVendor && !isInvitedVendor && !isCompanyVendor) {
        return sendError(res, "Work order not found", 404);
      }
    }

    let categoryName = null;
    if (workOrder.category) {
      if (mongoose.Types.ObjectId.isValid(workOrder.category)) {
        const cat = await Category.findById(workOrder.category).select("name");
        categoryName = cat?.name || null;
      } else {
        categoryName = workOrder.category;
      }
    }
    const woObj =
      req.user.role === "Vendor"
        ? withVendorAttachmentAccess(
            req.user,
            applyUnitKeyAccess(workOrder.toObject()),
            "workOrder",
          )
        : workOrder.toObject();
    const assignedToDisplay =
      woObj.assignedTo?.preferredName ||
      woObj.vendor?.company?.companyName ||
      woObj.assignedCompany?.companyName ||
      null;

    const dyn = workOrder.dynamicStatus?.name ?? "";
    const canEdit =
      workOrder.status === "open" && !["Completed", "Declined"].includes(dyn);

    return sendSuccess(res, "Work order fetched successfully", {
      workOrder: {
        ...withNormalizedAttachments(woObj),
        categoryName,
        assignedToDisplay,
        canEditStatus: canEdit,
      },
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch work order", 500);
  }
};

// Get WorkOrder summary for Reassign
exports.getWorkOrderReassignSummary = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureInScope(req, res, WO_GUARD, id))) return;

    const workOrder = await WorkOrder.findById(id)
      .select(
        "workOrderNumber workOrderType category building unit status description",
      )
      .populate({
        path: "building",
        select: "buildingAbbreviation formData.address",
      })
      .populate(UNIT_POPULATE)
      .lean();

    if (!workOrder) return sendError(res, "Work order not found", 404);

    let categoryName = workOrder.category || "—";
    if (
      workOrder.category &&
      mongoose.Types.ObjectId.isValid(workOrder.category)
    ) {
      const cat = await Category.findById(workOrder.category).select("name");
      categoryName = cat?.name || workOrder.category;
    }

    return sendSuccess(res, "Work order summary fetched", {
      workOrder: {
        _id: workOrder._id,
        workOrderNumber: workOrder.workOrderNumber,
        workOrderType: workOrder.workOrderType,
        category: categoryName,
        description: workOrder.description || "—",
        address: workOrder.building?.formData?.address || "—",
        status: workOrder.status,
        unit: workOrder.unit || null,
      },
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch work order summary",
      500,
    );
  }
};

// Update Work Order
exports.updateWorkOrder = withUploadCleanup(async (req, res) => {
  try {
    const { id } = req.params;
    // Attachments / fileUrl only change through the attachment plan below
    const updateData = stripAttachmentFields({ ...req.body });

    if (!(await ensureInScope(req, res, WO_GUARD, id))) return;

    if (updateData.dueDate) {
      validateFutureOrTodayDate(updateData.dueDate, "Due date");
    }

    const workOrder = await WorkOrder.findById(id);
    if (!workOrder) return sendError(res, "Work order not found", 404);

    // Building / unit — before any file side effect and both update branches
    const location = await applyLocationUpdate(req, updateData, workOrder);
    if (!location.ok) return sendError(res, location.message, location.status);

    // Attachments: work out keep / remove / replace / add (no side effects yet)
    const attachmentPlan = await prepareAttachmentUpdate(workOrder, req);
    if (attachmentPlan.error) return sendError(res, attachmentPlan.error, 400);
    // Uploads happen right before the save; removed files are deleted after it
    const applyAttachments = async () => {
      if (!attachmentPlan.changed) return;
      Object.assign(
        updateData,
        await applyAttachmentUpdate(req, attachmentPlan, WO_UPLOAD_FOLDER),
      );
    };

    if (updateData.dynamicStatus) {
      const statusExists = await WODynamicStatus.findById(
        updateData.dynamicStatus,
      );
      if (!statusExists) return sendError(res, "Invalid dynamic status", 400);
    }

    // Review fields only change through the review endpoint
    delete updateData.source;
    delete updateData.reviewStatus;
    delete updateData.reviewedBy;
    delete updateData.reviewedAt;
    delete updateData.reviewNotes;

    // Owner requests must be approved before a vendor is assigned
    if (
      workOrder.reviewStatus === "pending_review" &&
      (updateData.vendor || updateData.company)
    ) {
      return sendError(
        res,
        "Approve this owner request before assigning a vendor.",
        409,
      );
    }

    const incomingCompany = updateData.company;
    const currentCompany = workOrder.assignedCompany?.toString();
    const companyChanged =
      incomingCompany && incomingCompany !== currentCompany;

    // Never let "company" leak into a raw findByIdAndUpdate — it isn't a real field
    delete updateData.company;
    // Assignment fields only change through the company/reassign paths
    delete updateData.vendor;
    delete updateData.assignedCompany;
    delete updateData.vendorResponses;

    if (companyChanged) {
      if (!["Admin", "OfficeAdmin"].includes(req.user.role)) {
        return sendError(
          res,
          "Only Admin or Office Admin can reassign the vendor company",
          403,
        );
      }

      if (!(await ensureAssignableCompany(req, res, incomingCompany))) return;

      const vendorIds = await resolveCompanyVendorIds(incomingCompany);
      if (vendorIds.length === 0) {
        return sendError(
          res,
          "This company has no active vendor users to assign",
          400,
        );
      }

      const defaultStatus = await WODynamicStatus.findOne({ isDefault: true });
      if (!defaultStatus) {
        return sendError(
          res,
          "No default dynamic status set. Please configure one.",
          400,
        );
      }

      await cancelAllReminders(workOrder._id);

      updateData.assignmentType = "company";
      updateData.assignedCompany = incomingCompany;
      updateData.vendor = null;
      updateData.vendorResponses = vendorIds.map((userId) => ({
        user: userId,
        response: "pending",
      }));
      updateData.vendorResponse = "pending";
      updateData.dynamicStatus = updateData.dynamicStatus || defaultStatus._id;
      updateData.declinedDate = null;
      updateData.vendorSeenAt = null;
      updateData.reassignedAt = new Date();
      updateData.reassignedBy = req.user._id;

      await applyAttachments();
      const updated = await WorkOrder.findByIdAndUpdate(id, updateData, {
        new: true,
        runValidators: true,
      })
        .populate("dynamicStatus", "name description")
        .populate("assignedCompany", "companyName");
      await finishAttachmentUpdate(req, attachmentPlan, !!updated);
      AuditService.logActivity({ entityType: "work_order", entityId: workOrder._id, action: "assigned", actionDetails: `Work order ${workOrder.workOrderNumber} reassigned to ${updated?.assignedCompany?.companyName || "a vendor company"}`, changes: updated ? diffFields(workOrder, updated, WO_AUDIT_FIELDS) : [], buildingId: updated?.building || workOrder.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

      // Fire-and-forget notify — same helper already used at create time
      notifyVendorAssigned(updated, vendorIds).catch(console.error);

      return sendSuccess(
        res,
        "Work order updated and reassigned successfully",
        {
          workOrder: updated,
        },
      );
    }

    await applyAttachments();
    const updated = await WorkOrder.findByIdAndUpdate(id, updateData, {
      new: true,
      runValidators: true,
    }).populate("dynamicStatus", "name description");
    await finishAttachmentUpdate(req, attachmentPlan, !!updated);
    AuditService.logActivity({ entityType: "work_order", entityId: workOrder._id, action: "updated", actionDetails: `Work order ${workOrder.workOrderNumber} updated`, changes: updated ? diffFields(workOrder, updated, WO_AUDIT_FIELDS) : [], buildingId: updated?.building || workOrder.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Work order updated successfully", {
      workOrder: updated,
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to update work order", 500);
  }
});

// Update work order status
exports.updateWorkOrderStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!(await ensureInScope(req, res, WO_GUARD, id))) return;

    const workOrder = await WorkOrder.findByIdAndUpdate(
      id,
      { status },
      { new: true, runValidators: true },
    );

    if (!workOrder) return sendError(res, "Work order not found", 404);
    AuditService.logActivity({ entityType: "work_order", entityId: workOrder._id, action: "status_changed", actionDetails: `Work order ${workOrder.workOrderNumber} status set to ${status}`, buildingId: workOrder.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Work order status updated successfully", {
      workOrder,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to update work order status",
      500,
    );
  }
};

// Vendor Accept Work Order
exports.vendorAcceptWorkOrder = async (req, res) => {
  try {
    const { id } = req.params;
    const vendorId = req.user._id;

    const wo = await WorkOrder.findById(id);
    if (!wo) return sendError(res, "Work order not found", 404);

    if (wo.assignmentType === "direct") {
      // ── Legacy single-vendor path ──────────
      if (!wo.vendor || wo.vendor.toString() !== vendorId.toString()) {
        return sendError(
          res,
          "You are not allowed to accept this work order",
          403,
        );
      }
      if (wo.vendorResponse !== "pending") {
        return sendError(res, "Work order already responded", 400);
      }
      wo.vendorResponse = "accepted";
      wo.acceptedAt = new Date();
      await wo.save();
      AuditService.logActivity({ entityType: "work_order", entityId: wo._id, action: "accepted", actionDetails: `Work order ${wo.workOrderNumber} accepted by vendor`, buildingId: wo.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});
      await resolveAcceptDeclineReminder(wo._id, vendorId);
      await scheduleTenantContactReminder(wo);
      await resolveNotificationsForEntity(
        wo._id,
        ["WORK_ORDER_ASSIGNED", "WORK_ORDER_ACCEPT_DECLINE_REMINDER"],
        { userId: vendorId },
      );
      return sendSuccess(res, "Work order accepted", {
        workOrder: withVendorAttachmentAccess(req.user, wo, "workOrder"),
      });
    }

    // ── Company pool path ───────────────────────────────────────────
    const invited = wo.vendorResponses?.find(
      (r) => r.user.toString() === vendorId.toString(),
    );
    if (!invited) {
      return sendError(
        res,
        "You are not invited to respond to this work order",
        403,
      );
    }
    if (invited.response !== "pending") {
      return sendError(
        res,
        "You have already responded to this work order",
        400,
      );
    }

    // Atomic claim: only succeeds if nobody has claimed it yet (vendor === null)
    const claimed = await WorkOrder.findOneAndUpdate(
      {
        _id: id,
        vendor: null,
        vendorResponses: {
          $elemMatch: { user: vendorId, response: "pending" },
        },
      },
      {
        $set: {
          vendor: vendorId,
          vendorResponse: "accepted",
          acceptedAt: new Date(),
          "vendorResponses.$.response": "accepted",
          "vendorResponses.$.respondedAt": new Date(),
        },
      },
      { new: true },
    );

    if (!claimed) {
      // Someone else already claimed it in the meantime
      return sendError(
        res,
        "This work order has already been accepted by another team member",
        409,
      );
    }
    AuditService.logActivity({ entityType: "work_order", entityId: claimed._id, action: "accepted", actionDetails: `Work order ${claimed.workOrderNumber} accepted by vendor`, buildingId: claimed.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    // Mark everyone else invited as "superseded" and stop their reminders
    const otherVendorIds = claimed.vendorResponses
      .filter(
        (r) =>
          r.user.toString() !== vendorId.toString() && r.response === "pending",
      )
      .map((r) => r.user);

    if (otherVendorIds.length > 0) {
      await WorkOrder.updateOne(
        { _id: id },
        {
          $set: {
            "vendorResponses.$[elem].response": "superseded",
            "vendorResponses.$[elem].respondedAt": new Date(),
          },
        },
        {
          arrayFilters: [
            {
              "elem.user": { $in: otherVendorIds },
              "elem.response": "pending",
            },
          ],
        },
      );

      // Notify the losing vendors so it drops off their pending list
      const io = getIO();
      otherVendorIds.forEach((otherId) => {
        io.to(`user:${otherId.toString()}`).emit("vendor:work-order-claimed", {
          workOrderId: id,
        });
      });
    }

    await resolveNotificationsForEntity(claimed._id, [
      "WORK_ORDER_ASSIGNED",
      "WORK_ORDER_ACCEPT_DECLINE_REMINDER",
    ]);

    await resolveAcceptDeclineReminder(claimed._id, vendorId);
    await scheduleTenantContactReminder(claimed);

    return sendSuccess(res, "Work order accepted", {
      workOrder: withVendorAttachmentAccess(req.user, claimed, "workOrder"),
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to accept work order", 500);
  }
};

// Vendor Decline Work Order
exports.vendorDeclineWorkOrder = async (req, res) => {
  try {
    const { id } = req.params;
    const vendorId = req.user._id;

    const declinedStatus = await WODynamicStatus.findOne({ name: "Declined" });
    if (!declinedStatus) return sendError(res, "Declined status missing", 400);

    const wo = await WorkOrder.findById(id);
    if (!wo) return sendError(res, "Work order not found", 404);

    if (wo.assignmentType === "direct") {
      // ── Legacy path
      if (!wo.vendor || wo.vendor.toString() !== vendorId.toString()) {
        return sendError(
          res,
          "You are not allowed to decline this work order",
          403,
        );
      }
      if (wo.vendorResponse !== "pending") {
        return sendError(res, "Work order already responded", 400);
      }
      wo.vendorResponse = "declined";
      wo.dynamicStatus = declinedStatus._id;
      wo.declinedDate = new Date();
      wo.status = "open";
      await wo.save();
      AuditService.logActivity({ entityType: "work_order", entityId: wo._id, action: "declined", actionDetails: `Work order ${wo.workOrderNumber} declined by vendor`, buildingId: wo.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});
      await resolveAcceptDeclineReminder(wo._id, vendorId);
      await resolveNotificationsForEntity(
        wo._id,
        ["WORK_ORDER_ASSIGNED", "WORK_ORDER_ACCEPT_DECLINE_REMINDER"],
        { userId: vendorId },
      );
      return sendSuccess(res, "Work order declined", {
        workOrder: withVendorAttachmentAccess(req.user, wo, "workOrder"),
      });
    }

    // ── Company pool path ───────────────────────────────────────────
    const invited = wo.vendorResponses?.find(
      (r) => r.user.toString() === vendorId.toString(),
    );
    if (!invited)
      return sendError(
        res,
        "You are not invited to respond to this work order",
        403,
      );
    if (invited.response !== "pending") {
      return sendError(
        res,
        "You have already responded to this work order",
        400,
      );
    }

    const updated = await WorkOrder.findOneAndUpdate(
      {
        _id: id,
        vendorResponses: {
          $elemMatch: { user: vendorId, response: "pending" },
        },
      },
      {
        $set: {
          "vendorResponses.$.response": "declined",
          "vendorResponses.$.respondedAt": new Date(),
        },
      },
      { new: true },
    );

    // Own entry answered, superseded or expired in the meantime
    if (!updated) {
      return sendError(
        res,
        "You have already responded to this work order",
        400,
      );
    }

    // Only escalate to overall "declined" if EVERY invited vendor has declined
    const allDeclined = updated.vendorResponses.every(
      (r) => r.response === "declined",
    );
    AuditService.logActivity({ entityType: "work_order", entityId: updated._id, action: "declined", actionDetails: `Work order ${updated.workOrderNumber} ${allDeclined ? "declined by all invited vendors" : "declined by one invited vendor"}`, buildingId: updated.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});
    if (allDeclined) {
      updated.vendorResponse = "declined";
      updated.dynamicStatus = declinedStatus._id;
      updated.declinedDate = new Date();
      await updated.save();

      await notifyInternalUsers({
        eventType: "WORK_ORDER_ALL_VENDORS_DECLINED",
        title: "Work Order Declined by All Vendors",
        message: `No vendor at the assigned company accepted ${updated.workOrderNumber}. Please reassign.`,
        entityType: "WorkOrder",
        entityId: updated._id,
      }).catch(console.error);
    }

    await resolveAcceptDeclineReminder(updated._id, vendorId);

    await resolveNotificationsForEntity(
      updated._id,
      ["WORK_ORDER_ASSIGNED", "WORK_ORDER_ACCEPT_DECLINE_REMINDER"],
      { userId: vendorId },
    );

    return sendSuccess(res, "Work order declined", {
      workOrder: withVendorAttachmentAccess(req.user, updated, "workOrder"),
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to decline work order", 500);
  }
};

// Vendor Update Work Order
exports.vendorUpdateWorkOrder = async (req, res) => {
  try {
    const { id } = req.params;
    const updates = req.body;

    // Only dynamicStatus is allowed
    const allowed = ["dynamicStatus"];
    const invalid = Object.keys(updates).filter(
      (key) => !allowed.includes(key),
    );
    if (invalid.length > 0) {
      return sendError(res, `You cannot update: ${invalid.join(", ")}`, 400);
    }

    // Validate dynamicStatus sent
    let newStatus = null;
    if (updates.dynamicStatus) {
      newStatus = await WODynamicStatus.findById(updates.dynamicStatus);
      if (!newStatus) {
        return sendError(res, "Invalid dynamic status", 400);
      }

      // Vendors CANNOT update to Completed & Declined
      if (["Completed", "Declined"].includes(newStatus.name)) {
        return sendError(
          res,
          `Vendors are not allowed to change status to ${newStatus.name}`,
          403,
        );
      }
    }

    const workOrder = await WorkOrder.findById(id);
    if (!workOrder) return sendError(res, "Work order not found", 404);

    // Ensure vendor owns the work order
    if (workOrder.vendor.toString() !== req.user._id.toString()) {
      return sendError(res, "Unauthorized vendor", 403);
    }
    assertVendorAccepted(workOrder);

    const currentDyn = workOrder.dynamicStatus?.toString();
    let currentStatusName = "";

    if (currentDyn) {
      const ds = await WODynamicStatus.findById(currentDyn);
      currentStatusName = ds?.name;
    }

    if (["Completed", "Declined"].includes(currentStatusName)) {
      return sendError(
        res,
        `You cannot change dynamic status because it is already marked as ${currentStatusName}`,
        400,
      );
    }

    // BLOCK if primary status is closed
    if (workOrder.status === "closed") {
      return sendError(
        res,
        "You cannot update status because the work order is already closed",
        400,
      );
    }

    const previousStatusName = currentStatusName;

    if (newStatus && newStatus.name === "Declined") {
      workOrder.dynamicStatus = newStatus._id;
      workOrder.declinedDate = new Date();
      workOrder.status = "open";
    } else {
      // Normal update
      Object.assign(workOrder, updates);
    }

    await workOrder.save();
    AuditService.logActivity({ entityType: "work_order", entityId: workOrder._id, action: "status_changed", actionDetails: `Work order ${workOrder.workOrderNumber} status updated by vendor`, changes: newStatus ? [{ field: "dynamicStatus", oldValue: previousStatusName || null, newValue: newStatus.name }] : [], buildingId: workOrder.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    if (updates.dynamicStatus) {
      await applyDynamicStatusChangeSideEffects(workOrder, previousStatusName);
    }

    const updated = await WorkOrder.findById(id).populate(
      "dynamicStatus",
      "name description",
    );

    return sendSuccess(res, "Work order updated", {
      workOrder: withVendorAttachmentAccess(req.user, updated, "workOrder"),
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to update work order", 500);
  }
};

// Vendor Bulk Update Work Order Status
exports.vendorBulkUpdateWorkOrderStatus = async (req, res) => {
  try {
    const vendorId = req.user._id;
    const { ids, dynamicStatus } = req.body;

    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return sendError(res, "No work order IDs provided", 400);
    }

    if (!dynamicStatus) {
      return sendError(res, "dynamicStatus is required", 400);
    }

    // Validate Status
    const statusExists = await WODynamicStatus.findById(dynamicStatus);
    if (!statusExists) {
      return sendError(res, "Invalid dynamic status", 400);
    }

    // Restriction: Vendor cannot set Completed
    if (["Completed", "Declined"].includes(statusExists.name)) {
      return sendError(
        res,
        `You are not allowed to update status to ${statusExists.name}`,
        403,
      );
    }

    // Ensure vendor owns all work orders
    const workOrders = await WorkOrder.find({
      _id: { $in: ids },
      vendor: vendorId,
    });

    if (workOrders.length !== ids.length) {
      return sendError(
        res,
        "One or more work orders do not belong to this vendor",
        403,
      );
    }

    for (const wo of workOrders) {
      const dyn = await WODynamicStatus.findById(wo.dynamicStatus);
      const dynName = dyn?.name;

      if (["Completed", "Declined"].includes(dynName)) {
        return sendError(
          res,
          `Cannot update Work Order ${wo.workOrderNumber} because its status is already ${dynName}`,
          400,
        );
      }

      if (wo.status === "closed") {
        return sendError(
          res,
          `Cannot update Work Order ${wo.workOrderNumber} because it is already closed`,
          400,
        );
      }
    }

    // Bulk update
    let updateFields = { dynamicStatus };

    if (statusExists.name === "Declined") {
      updateFields.declinedDate = new Date();
      updateFields.status = "open";
    }
    await WorkOrder.updateMany({ _id: { $in: ids } }, { $set: updateFields });
    AuditService.logMany(workOrders.map((wo) => ({ entityType: "work_order", entityId: wo._id, action: "status_changed", actionDetails: `Work order ${wo.workOrderNumber} status set to ${statusExists.name} (bulk)`, buildingId: wo.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }))).catch(() => {});

    await Promise.all(
      workOrders.map(async (wo) => {
        const dyn = await WODynamicStatus.findById(wo.dynamicStatus);
        const freshWo = await WorkOrder.findById(wo._id);
        await applyDynamicStatusChangeSideEffects(freshWo, dyn?.name);
      }),
    );

    return sendSuccess(res, "Statuses updated successfully", {
      updatedCount: ids.length,
    });
  } catch (err) {
    return sendError(res, err.message || "Bulk update failed", 500);
  }
};

// Vendor Request Due Date Extension
exports.vendorRequestDueDateExtension = async (req, res) => {
  try {
    const { id } = req.params;
    const { requestedDate, reason } = req.body;

    if (!requestedDate) {
      return sendError(res, "Requested due date is required", 400);
    }

    if (!reason || !reason.trim()) {
      return sendError(res, "Extension reason is required", 400);
    }

    const workOrder = await WorkOrder.findById(id);
    if (!workOrder) return sendError(res, "Work order not found", 404);

    const currentDueDate = workOrder.dueDate;
    const requested = new Date(requestedDate);

    if (!currentDueDate) {
      return sendError(
        res,
        "Cannot request extension because due date is not set",
        400,
      );
    }

    const maxAllowedDate = addMonths(currentDueDate, 3);
    if (requested > maxAllowedDate) {
      return sendError(
        res,
        "Extension request cannot exceed 3 months from the current due date",
        400,
      );
    }

    if (!workOrder.vendor) {
      return sendError(
        res,
        "This work order is not assigned to any vendor",
        403,
      );
    }

    if (workOrder.vendor.toString() !== req.user._id.toString()) {
      return sendError(
        res,
        "You can request an extension only for work orders assigned to you",
        403,
      );
    }
    assertVendorAccepted(workOrder);

    if (workOrder.status === "closed") {
      return sendError(
        res,
        "Cannot request due date extension for a closed work order",
        400,
      );
    }

    const dyn = await WODynamicStatus.findById(workOrder.dynamicStatus);
    if (["Completed", "Declined"].includes(dyn?.name)) {
      return sendError(
        res,
        "Cannot request extension for completed or declined work order",
        400,
      );
    }

    // Prevent multiple pending requests
    if (
      workOrder.dueDateExtension?.status === "pending" &&
      workOrder.dueDateExtension?.requestedDate
    ) {
      return sendError(
        res,
        "An extension request is already pending approval",
        400,
      );
    }

    // Save previous extension to history if it exists
    if (workOrder.dueDateExtension?.reason) {
      if (!workOrder.dueDateExtensionHistory) {
        workOrder.dueDateExtensionHistory = [];
      }

      workOrder.dueDateExtensionHistory.push({
        requestedBy: workOrder.dueDateExtension.requestedBy,
        requestedDate: workOrder.dueDateExtension.requestedDate,
        requestedAt: workOrder.dueDateExtension.requestedAt,
        reason: workOrder.dueDateExtension.reason,
        status: workOrder.dueDateExtension.status,
        reviewedBy: workOrder.dueDateExtension.reviewedBy,
        reviewedAt: workOrder.dueDateExtension.reviewedAt,
        reviewRemarks: workOrder.dueDateExtension.reviewRemarks,
      });
    }

    // Create new extension request
    workOrder.dueDateExtension = {
      requestedBy: req.user._id,
      requestedDate: new Date(requestedDate),
      requestedAt: new Date(),
      reason,
      status: "pending",
    };

    workOrder.markModified("dueDateExtension");
    workOrder.markModified("dueDateExtensionHistory");
    await workOrder.save();

    // Socket / Notification
    getIO()
      .to(`workorder:${workOrder._id}`)
      .emit("work-order:due-date-extension-requested", {
        workOrderId: workOrder._id,
        workOrderNumber: workOrder.workOrderNumber,
      });

    getIO()
      .to(`workorder:${workOrder._id}`)
      .emit("timeline:new-item", {
        workOrderId: workOrder._id,
        item: {
          _id: "extension_current",
          type: "extension_request",
          description: reason,
          requestedDate,
          status: "pending",
          createdBy: req.user._id,
          createdAt: new Date(),
        },
      });

    await notifyInternalUsers({
      eventType: "DUE_DATE_EXTENSION_REQUESTED",
      title: "Due Date Extension Requested",
      message: `Vendor requested a due date extension for ${workOrder.workOrderNumber}. Please review.`,
      entityType: "WorkOrder",
      entityId: workOrder._id,
    }).catch(console.error);

    return sendSuccess(res, "Due date extension requested", {
      workOrder: withVendorAttachmentAccess(req.user, workOrder, "workOrder"),
    });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

// Approve / Reject Due Date Extension by internal staff
exports.reviewDueDateExtension = async (req, res) => {
  try {
    const { id } = req.params;
    const { action, remarks } = req.body;

    if (!["Admin", "OfficeAdmin", "RepairsTeam"].includes(req.user.role)) {
      return sendError(
        res,
        "You are not authorized to review due date extensions",
        403,
      );
    }

    if (!["approved", "rejected"].includes(action)) {
      return sendError(res, "Invalid action", 400);
    }

    if (action === "rejected" && (!remarks || !remarks.trim())) {
      return sendError(
        res,
        "Remarks are mandatory when rejecting an extension request",
        400,
      );
    }

    if (!(await ensureInScope(req, res, WO_GUARD, id))) return;

    const workOrder = await WorkOrder.findById(id);
    if (!workOrder || !workOrder.dueDateExtension) {
      return sendError(res, "No extension request found", 404);
    }

    if (workOrder.dueDateExtension.status !== "pending") {
      return sendError(res, "Request already reviewed", 400);
    }

    workOrder.dueDateExtension.status = action;
    workOrder.dueDateExtension.reviewedBy = req.user._id;
    workOrder.dueDateExtension.reviewedAt = new Date();
    workOrder.dueDateExtension.reviewRemarks = remarks || null;

    if (action === "approved") {
      const newDueDate = workOrder.dueDateExtension.requestedDate;

      if (!newDueDate) {
        return sendError(res, "Requested due date missing", 400);
      }

      workOrder.dueDate = new Date(newDueDate);
    }

    // Move reviewed extension to history
    if (!workOrder.dueDateExtensionHistory) {
      workOrder.dueDateExtensionHistory = [];
    }

    workOrder.dueDateExtensionHistory.push({
      requestedBy: workOrder.dueDateExtension.requestedBy,
      requestedDate: workOrder.dueDateExtension.requestedDate,
      requestedAt: workOrder.dueDateExtension.requestedAt,
      reason: workOrder.dueDateExtension.reason,
      status: workOrder.dueDateExtension.status,
      reviewedBy: workOrder.dueDateExtension.reviewedBy,
      reviewedAt: workOrder.dueDateExtension.reviewedAt,
      reviewRemarks: workOrder.dueDateExtension.reviewRemarks,
    });

    // Clear current extension
    workOrder.dueDateExtension = undefined;

    workOrder.markModified("dueDate");
    workOrder.markModified("dueDateExtension");
    workOrder.markModified("dueDateExtensionHistory");
    await workOrder.save();

    if (workOrder.vendor) {
      await createNotification({
        user: workOrder.vendor,
        role: "Vendor",
        type: "DUE_DATE_EXTENSION_REVIEWED",
        title:
          action === "approved"
            ? "Due Date Extension Approved"
            : "Due Date Extension Rejected",
        message:
          action === "approved"
            ? `Your extension request for ${workOrder.workOrderNumber} was approved. New due date: ${new Date(workOrder.dueDate).toLocaleDateString()}.`
            : `Your extension request for ${workOrder.workOrderNumber} was rejected.${remarks ? ` Reason: ${remarks}` : ""}`,
        entityType: "WorkOrder",
        entityId: workOrder._id,
      }).catch(console.error);
    }

    // Notify vendor
    getIO()
      .to(`user:${workOrder.vendor}`)
      .emit("work-order:due-date-extension-reviewed", {
        workOrderId: workOrder._id,
        status: action,
        newDueDate: workOrder.dueDate,
        remarks: remarks,
      });

    getIO()
      .to(`workorder:${workOrder._id}`)
      .emit("timeline:new-item", {
        workOrderId: workOrder._id,
        item: {
          _id: `extension_review_${Date.now()}`,
          type: "extension_review",
          description: remarks,
          status: action, // approved | rejected
          createdBy: req.user._id,
          createdAt: new Date(),
        },
      });

    return sendSuccess(res, `Request ${action}`, { workOrder });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

// Vendor Mark Work Orders as Completed
exports.markWorkOrderCompleted = async (req, res) => {
  try {
    const { id } = req.params;
    const { note, keyReturnOption, invoiceOption, invoiceDescription } =
      req.body;

    // Internal users: team scope (vendor path unchanged)
    if (
      req.user.role !== "Vendor" &&
      !(await ensureInScope(req, res, WO_GUARD, id))
    )
      return;

    const workOrder = await WorkOrder.findById(id).populate(
      "dynamicStatus",
      "name",
    );
    if (!workOrder) return sendError(res, "Work order not found", 404);

    if (req.user.role === "Vendor") {
      if (
        !workOrder.vendor ||
        workOrder.vendor.toString() !== req.user._id.toString()
      ) {
        return sendError(res, "Not authorized", 403);
      }
      assertVendorAccepted(workOrder);
    }

    if (workOrder.dynamicStatus?.name === "Completed") {
      return sendError(
        res,
        "This work order has already been marked as completed",
        409,
      );
    }
    if (workOrder.status === "closed") {
      return sendError(res, "This work order is already closed", 409);
    }

    if (invoiceOption === "upload_now") {
      if (!req.body.invoiceId) {
        return sendError(
          res,
          "Invoice must be uploaded and confirmed first",
          400,
        );
      }
      await finalizeInvoice(workOrder, req.body.invoiceId, req.user._id);
      // ── Assign bill number now that the invoice is finalized ──────────
      await assignBillNumberIfMissing(req.body.invoiceId);
    }

    if (workOrder.keyIssued === true && !keyReturnOption) {
      return sendError(
        res,
        "Key return selection is mandatory because a key was issued",
        400,
      );
    }

    // if (workOrder.keyIssued) {
    //   if (finalKeyOption === "returned_now") {
    //     workOrder.keyIssued = false;
    //     workOrder.keyReturnStatus = "Returned";
    //   } else if (finalKeyOption === "return_later") {
    //     workOrder.keyReturnStatus = "Return Later";
    //   }
    // }    let invoiceUrl = null;

    if (invoiceOption === "upload_now" && req.files?.length > 0) {
      let invoiceCategory = await NoteCategory.findOne({ name: "Invoice" });
      if (!invoiceCategory) {
        invoiceCategory = await NoteCategory.create({
          name: "Invoice",
          createdBy: req.user._id,
        });
      }

      const invoiceMeta = JSON.parse(req.body.invoiceDocuments || "[]");

      for (let i = 0; i < req.files.length; i++) {
        const file = req.files[i];
        const metadata = invoiceMeta[i] || {};
        const fileType = getFileType(file.mimetype);
        const invoiceUrl = await uploadFile(file, "uploads/Repair/workOrders", {
          uploadedBy: req.user._id,
          actorId: req.impersonatedBy || req.user._id,
        });

        await Document.create({
          fileName: metadata.fileName || file.originalname,
          originalFileName: file.originalname,
          description: metadata.description || "",
          category: invoiceCategory._id,
          fileType,
          mimeType: file.mimetype,
          fileSize: file.size,
          fileUrl: invoiceUrl,
          workOrder: id,
          uploadedBy: req.user._id,
        });
      }

      workOrder.invoiceUploaded = true;
      workOrder.invoicePending = false;
    }

    if (invoiceOption === "upload_later") {
      workOrder.invoiceUploaded = false;
      workOrder.invoicePending = true;

      // ── EXISTING one-shot notification (keep as-is) ──────────────────────
      await createNotification({
        user: workOrder.vendor,
        role: "Vendor",
        type: "INVOICE_UPLOAD_PENDING",
        title: "Invoice Upload Pending",
        message: `Please upload invoice for ${workOrder.workOrderNumber}`,
        entityType: "WorkOrder",
        entityId: workOrder._id,
      });
    }

    if (invoiceOption === "upload_now") {
      workOrder.invoicePending = false;
      workOrder.invoiceUploaded = true;
    }

    if (note) {
      let vendorCategory = await NoteCategory.findOne({ name: "Vendor" });
      if (!vendorCategory) {
        vendorCategory = await NoteCategory.create({
          name: "Vendor",
          createdBy: req.user._id,
        });
      }

      const createdNote = await Note.create({
        workOrder: id,
        category: vendorCategory._id,
        subject: "Completion Note",
        description: note,
        createdBy: req.user._id,
      });

      getIO()
        .to(`workorder:${id}`)
        .emit("timeline:new-item", {
          workOrderId: id,
          item: {
            _id: createdNote._id,
            type: "note",
            description: createdNote.description,
            createdBy: req.user._id,
            createdAt: createdNote.createdAt,
          },
        });
    }

    const completedStatus = await WODynamicStatus.findOne({
      name: "Completed",
    });
    if (!completedStatus)
      return sendError(res, "Completed status missing", 400);
    // workOrder.dynamicStatus = completedStatus._id;
    // workOrder.completeDate = new Date();

    // // Primary status logic
    // workOrder.status = invoiceOption === "upload_now" ? "closed" : "open";
    await completeWorkOrder(workOrder, {
      invoiceUploaded: invoiceOption === "upload_now",
      keyReturnOption,
      validateKey: true,
    });

    await workOrder.save();
    AuditService.logActivity({ entityType: "work_order", entityId: workOrder._id, action: "completed", actionDetails: `Work order ${workOrder.workOrderNumber} marked completed${invoiceOption === "upload_now" ? " with invoice" : invoiceOption === "upload_later" ? ", invoice to follow" : ""}${note ? " (completion note added)" : ""}`, buildingId: workOrder.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    await notifyInternalUsers({
      eventType: "WORK_ORDER_COMPLETED",
      title: "Work Order Completed",
      message: `${workOrder.workOrderNumber} marked completed by vendor`,
      entityType: "WorkOrder",
      entityId: workOrder._id,
      metadata: {
        workOrderNumber: workOrder.workOrderNumber,
        buildingId: workOrder.building,
        vendorId: workOrder.vendor,
      },
    }).catch(console.error);

    // ── REMINDER ENGINE: schedule recurring reminders ─────────────────────
    // Invoice reminder — only when vendor chose "upload later"
    // if (workOrder.invoicePending) {
    //   await scheduleReminder({
    //     reminderType: "INVOICE_UPLOAD_PENDING",
    //     entityType: "WorkOrder",
    //     entityId: workOrder._id,
    //     userId: workOrder.vendor,
    //     role: "Vendor",
    //     cycleId: "VENDOR_DEFAULT",
    //     title: "Invoice Upload Pending",
    //     message: `Please upload the invoice for work order ${workOrder.workOrderNumber}.`,
    //     metadata: { workOrderNumber: workOrder.workOrderNumber },
    //   });
    // }

    if (workOrder.invoicePending) {
      await scheduleInvoiceVendorReminder(workOrder);
    }

    // Key return reminder — only when key was issued and vendor chose "return later"
    if (workOrder.keyReturn?.status === "pending") {
      await scheduleKeyReturnReminder(workOrder);
    }

    return sendSuccess(res, "Work order marked as completed", {
      workOrder: withVendorAttachmentAccess(req.user, workOrder, "workOrder"),
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to complete work order", 500);
  }
};

// Vendor Upload Invoice Later
exports.vendorUploadInvoiceLater = async (req, res) => {
  try {
    const { id } = req.params;

    const workOrder = await WorkOrder.findById(id).populate(
      "dynamicStatus",
      "name",
    );
    if (!workOrder) return sendError(res, "Work order not found", 404);

    //  Vendor security
    if (
      req.user.role === "Vendor" &&
      (!workOrder.vendor ||
        workOrder.vendor.toString() !== req.user._id.toString())
    ) {
      return sendError(res, "Not authorized", 403);
    }

    if (workOrder.dynamicStatus?.name !== "Completed") {
      return sendError(
        res,
        "Invoice can only be uploaded after work order is completed",
        400,
      );
    }

    if (!req.files || req.files.length === 0) {
      return sendError(res, "At least one invoice file is required", 400);
    }

    // Ensure Invoice category
    let invoiceCategory = await NoteCategory.findOne({ name: "Invoice" });
    if (!invoiceCategory) {
      invoiceCategory = await NoteCategory.create({
        name: "Invoice",
        createdBy: req.user._id,
      });
    }

    const invoiceMeta = JSON.parse(req.body.invoiceDocuments || "[]");

    for (let i = 0; i < req.files.length; i++) {
      const file = req.files[i];
      const metadata = invoiceMeta[i] || {};

      const fileType = getFileType(file.mimetype);
      const invoiceUrl = await uploadFile(file, "uploads/Repair/invoices", {
        uploadedBy: req.user._id,
        actorId: req.impersonatedBy || req.user._id,
      });

      await Document.create({
        fileName: metadata.fileName || file.originalname,
        originalFileName: file.originalname,
        description: metadata.description || "",
        category: invoiceCategory._id,
        fileType,
        mimeType: file.mimetype,
        fileSize: file.size,
        fileUrl: invoiceUrl,
        workOrder: id,
        uploadedBy: req.user._id,
      });
    }

    //  CENTRALIZED STATE TRANSITION
    await completeWorkOrder(workOrder, {
      invoiceUploaded: true,
      validateKey: false,
    });

    await workOrder.save();
    AuditService.logActivity({ entityType: "work_order", entityId: workOrder._id, action: "uploaded", actionDetails: `Invoice uploaded for work order ${workOrder.workOrderNumber} (${req.files.length} file(s))`, buildingId: workOrder.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    await notifyInternalUsers({
      eventType: "INVOICE_UPLOADED",
      title: "Invoice Uploaded",
      message: `Invoice uploaded for ${workOrder.workOrderNumber}`,
      entityType: "WorkOrder",
      entityId: workOrder._id,
    }).catch(console.error);

    // ── REMINDER ENGINE: stop invoice reminders — action is done ─────────
    await resolveNotificationsForEntity(
      workOrder._id,
      "INVOICE_UPLOAD_PENDING",
    );

    return sendSuccess(res, "Invoice uploaded successfully", {
      workOrder: withVendorAttachmentAccess(req.user, workOrder, "workOrder"),
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to upload invoice", 500);
  }
};

exports.vendorConfirmKeyReturn = async (req, res) => {
  const { id } = req.params;

  const workOrder = await WorkOrder.findById(id).populate(
    "dynamicStatus",
    "name",
  );
  if (!workOrder) return sendError(res, "Work order not found", 404);

  if (
    !workOrder.vendor ||
    workOrder.vendor.toString() !== req.user._id.toString()
  ) {
    return sendError(res, "Unauthorized", 403);
  }

  if (workOrder.dynamicStatus?.name !== "Completed") {
    return sendError(res, "Work order not completed", 400);
  }

  if (workOrder.keyReturn?.status !== "pending") {
    return sendError(res, "No pending key return", 400);
  }

  // workOrder.keyIssued = false;
  workOrder.keyReturn.status = "returned";
  workOrder.keyReturn.returnedAt = new Date();
  workOrder.keyReturn.returnedBy = req.user._id;

  await workOrder.save();

  await notifyInternalUsers({
    eventType: "KEY_RETURNED",
    title: "Keys Returned",
    message: `Keys returned for ${workOrder.workOrderNumber}`,
    entityType: "WorkOrder",
    entityId: workOrder._id,
  }).catch(console.error);

  // ── REMINDER ENGINE: stop key return reminders — action is done ───────
  await resolveNotificationsForEntity(workOrder._id, "KEY_RETURN_PENDING");

  return sendSuccess(res, "Key return confirmed", {
    workOrder: withVendorAttachmentAccess(req.user, workOrder, "workOrder"),
  });
};

exports.vendorBulkConfirmKeyReturn = async (req, res) => {
  try {
    const vendorId = req.user._id;
    const { ids } = req.body;

    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return sendError(res, "Work order IDs are required", 400);
    }

    const workOrders = await WorkOrder.find({
      _id: { $in: ids },
      vendor: vendorId,
    }).populate("dynamicStatus", "name");

    if (workOrders.length !== ids.length) {
      return sendError(
        res,
        "One or more work orders are invalid or unauthorized",
        403,
      );
    }

    const errors = [];
    const eligibleIds = [];

    for (const wo of workOrders) {
      if (wo.dynamicStatus?.name !== "Completed") {
        errors.push({
          workOrderId: wo._id,
          reason: "Work order not completed",
        });
        continue;
      }

      if (wo.keyReturn?.status !== "pending") {
        errors.push({
          workOrderId: wo._id,
          reason: "No pending key return",
        });
        continue;
      }

      eligibleIds.push(wo._id);
    }

    if (eligibleIds.length === 0) {
      return sendError(res, "No eligible work orders for key return", 400);
    }

    await WorkOrder.updateMany(
      { _id: { $in: eligibleIds } },
      {
        $set: {
          // keyIssued: false,
          "keyReturn.status": "returned",
          "keyReturn.returnedAt": new Date(),
          "keyReturn.returnedBy": vendorId,
        },
      },
    );

    // getIO().to(`vendor:${vendorId}`).emit("work-order:key-returned", {
    //   workOrderIds: eligibleIds,
    // });

    // ── REMINDER ENGINE: resolve key reminders for all confirmed IDs ──────
    await Promise.all(
      eligibleIds.map((entityId) =>
        resolveNotificationsForEntity(entityId, "KEY_RETURN_PENDING"),
      ),
    );

    return sendSuccess(res, "Key return confirmed", {
      totalRequested: ids.length,
      successCount: eligibleIds.length,
      failedCount: errors.length,
      failures: errors,
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to confirm key return", 500);
  }
};

// Get Work Order Timeline (Notes + Extension Activities)
exports.getWorkOrderTimeline = async (req, res) => {
  try {
    const { workOrderId } = req.params;
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || DEFAULT_LIMIT;
    const skip = (page - 1) * limit;
    const includeMeta = req.query.includeMeta === "true";

    // Internal team scope / vendor rule (same as GET /work-orders/:id)
    if (!(await ensureRepairEntityAccess(req, res, "workOrder", workOrderId)))
      return;

    const workOrder = await WorkOrder.findById(workOrderId)
      .populate(
        "dueDateExtension.requestedBy",
        "preferredName email profileImage",
      )
      .populate(
        "dueDateExtension.reviewedBy",
        "preferredName email profileImage",
      )
      .populate(
        "dueDateExtensionHistory.requestedBy",
        "preferredName email profileImage",
      )
      .populate(
        "dueDateExtensionHistory.reviewedBy",
        "preferredName email profileImage",
      );

    if (!workOrder) {
      return sendError(res, "Work order not found", 404);
    }

    // NOTES — PAGINATED
    const notes = await Note.find({ workOrder: workOrderId })
      .populate("category", "name")
      .populate("createdBy", "preferredName technicianName email profileImage")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    let timelineItems = [];

    notes.forEach((note) => {
      timelineItems.push({
        _id: note._id,
        type: "note",
        description: note.description,
        category: note.category,
        createdBy: note.createdBy,
        createdAt: note.createdAt,
      });
    });

    // EXTENSIONS (only once – first page)
    if (page === 1 && includeMeta) {
      if (workOrder.dueDateExtension?.reason) {
        timelineItems.push({
          _id: "extension_current",
          type: "extension_request",
          description: workOrder.dueDateExtension.reason,
          requestedDate: workOrder.dueDateExtension.requestedDate,
          status: workOrder.dueDateExtension.status,
          createdBy: workOrder.dueDateExtension.requestedBy,
          createdAt: workOrder.dueDateExtension.requestedAt,
        });
      }

      workOrder.dueDateExtensionHistory?.forEach((ext, index) => {
        timelineItems.push({
          _id: `extension_request_${index}`,
          type: "extension_request",
          description: ext.reason,
          requestedDate: ext.requestedDate,
          status: ext.status,
          createdBy: ext.requestedBy,
          createdAt: ext.requestedAt,
        });

        if (ext.reviewRemarks) {
          timelineItems.push({
            _id: `extension_review_${index}`,
            type: "extension_review",
            description: ext.reviewRemarks,
            status: ext.status,
            createdBy: ext.reviewedBy,
            createdAt: ext.reviewedAt,
          });
        }
      });
    }

    const totalNotes = await Note.countDocuments({ workOrder: workOrderId });

    timelineItems.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    return sendSuccess(res, "Timeline fetched", {
      timeline: timelineItems,
      pagination: {
        page,
        limit,
        hasMore: skip + notes.length < totalNotes,
      },
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch timeline", 500);
  }
};

// Count work orders assigned to vendor
exports.getVendorNewWorkOrderCount = async (req, res) => {
  try {
    const vendorId = req.user._id;

    const count = await WorkOrder.countDocuments({
      // vendor: vendorId,
      // vendorResponse: "pending",
      status: "open",
      $or: [
        {
          vendor: vendorId,
          vendorResponse: "pending",
          vendorSeenAt: null,
        },

        {
          vendorResponses: {
            $elemMatch: {
              user: vendorId,
              response: "pending",
              seenAt: null,
            },
          },
        },
      ],
      // vendorSeenAt: null,
    });

    return sendSuccess(res, "New work order count fetched", { count });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch count", 500);
  }
};

// Vendor Chat Work Orders
exports.getVendorChatWorkOrders = async (req, res) => {
  try {
    const vendorId = req.user._id;

    const workOrders = await WorkOrder.find({
      vendor: vendorId,
    })
      .select("_id workOrderNumber status unit")
      .populate({
        path: "building",
        select: "formData.address",
      })
      .populate(UNIT_POPULATE)
      .sort({ createdAt: -1 });

    return sendSuccess(res, "Chat work orders fetched", {
      workOrders,
    });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

// Combined WO + SA list for the "start a chat" picker.
exports.getVendorChatEntities = async (req, res) => {
  try {
    const vendorId = req.user._id;

    const pipeline = [
      { $match: { vendor: vendorId } },
      {
        $project: {
          entityType: { $literal: "WorkOrder" },
          number: "$workOrderNumber",
          status: "$status",
          building: "$building",
          unit: { $ifNull: ["$unit", null] },
          createdAt: "$createdAt",
        },
      },
      {
        $unionWith: {
          coll: "serviceagreements",
          pipeline: [
            { $match: { vendor: vendorId } },
            {
              $project: {
                entityType: { $literal: "ServiceAgreement" },
                number: "$serviceAgreementNumber",
                status: "$status",
                building: "$building",
                unit: { $ifNull: ["$unit", null] },
                createdAt: "$createdAt",
              },
            },
          ],
        },
      },
      { $sort: { createdAt: -1 } },
    ];

    const entities = await WorkOrder.aggregate(pipeline);
    const populated = await WorkOrder.populate(entities, [
      { path: "building", select: "formData.address" },
      UNIT_POPULATE,
    ]);

    return sendSuccess(res, "Chat entities fetched", { entities: populated });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch chat entities", 500);
  }
};

// Delete Work Order
exports.deleteWorkOrder = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureInScope(req, res, WO_GUARD, id))) return;

    const workOrder = await WorkOrder.findById(id);

    if (!workOrder) return sendError(res, "Work order not found", 404);
    await deleteStoredFiles(workOrder);

    // ── REMINDER ENGINE: cancel any active reminders for this entity ──────
    await cancelAllReminders(workOrder._id);

    await WorkOrder.findByIdAndDelete(id);
    AuditService.logActivity({ entityType: "work_order", entityId: workOrder._id, action: "deleted", actionDetails: `Work order ${workOrder.workOrderNumber} deleted`, buildingId: workOrder.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Work order deleted successfully");
  } catch (err) {
    return sendError(res, err.message || "Failed to delete work order", 500);
  }
};

// Bulk Delete Work Orders
exports.bulkDeleteWorkOrders = async (req, res) => {
  try {
    const { ids } = req.body;
    if (!ids?.length) return sendError(res, "No work order IDs provided", 400);

    // Team scope: out-of-scope ids are skipped (Admin unscoped)
    const scopedFilter = withScope(
      { _id: { $in: ids } },
      await getWorkOrderScope(req.user),
    );

    const workOrders = await WorkOrder.find(scopedFilter);
    for (const wo of workOrders) {
      await deleteStoredFiles(wo);
      // ── REMINDER ENGINE: cancel reminders per entity ───────────────────
      await cancelAllReminders(wo._id);
    }

    const result = await WorkOrder.deleteMany(scopedFilter);
    AuditService.logMany(workOrders.map((wo) => ({ entityType: "work_order", entityId: wo._id, action: "deleted", actionDetails: `Work order ${wo.workOrderNumber} deleted (bulk)`, buildingId: wo.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }))).catch(() => {});
    return sendSuccess(
      res,
      `${result.deletedCount} work orders deleted successfully`,
    );
  } catch (err) {
    return sendError(res, err.message || "Failed to delete work orders", 500);
  }
};

// Close Work Order
exports.closeWorkOrder = async (req, res) => {
  try {
    const { id } = req.params;
    const { comments } = req.body;

    // Internal users: team scope (vendor path unchanged)
    if (
      req.user.role !== "Vendor" &&
      !(await ensureInScope(req, res, WO_GUARD, id, true))
    )
      return;

    const workOrder = await WorkOrder.findById(id);
    if (!workOrder) {
      return res
        .status(404)
        .json({ success: false, message: "Work order not found" });
    }

    /**
     * 📌 Vendor Security Rule
     * Vendors can ONLY close work orders assigned to them.
     * Internal roles skip this check.
     */
    if (req.user.role === "Vendor") {
      if (!workOrder.vendor) {
        return res.status(403).json({
          success: false,
          message: "This work order is not assigned to any vendor",
        });
      }

      if (workOrder.vendor.toString() !== req.user._id.toString()) {
        return res.status(403).json({
          success: false,
          message: "You are not allowed to close this work order",
        });
      }
      assertVendorAccepted(workOrder);
    }

    workOrder.status = "closed";
    workOrder.completeDate = new Date();

    if (comments) {
      workOrder.closingComments = comments;
    }

    await workOrder.save();
    AuditService.logActivity({ entityType: "work_order", entityId: workOrder._id, action: "closed", actionDetails: `Work order ${workOrder.workOrderNumber} closed${comments ? " with comments" : ""}`, buildingId: workOrder.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    res.json({
      success: true,
      message: "Work order closed successfully",
      data: withVendorAttachmentAccess(req.user, workOrder, "workOrder"),
    });
  } catch (error) {
    console.error("Error closing work order:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// Reopen Work Order
exports.reopenWorkOrder = async (req, res) => {
  try {
    const { id } = req.params;
    const { comments } = req.body;

    if (!(await ensureInScope(req, res, WO_GUARD, id))) return;

    const workOrder = await WorkOrder.findById(id);

    if (!workOrder) {
      return sendError(res, "Work order not found", 404);
    }

    if (workOrder.status !== "closed") {
      return sendError(res, "Only closed work orders can be reopened", 400);
    }

    workOrder.status = "open";
    workOrder.reopenComments = comments || null;
    workOrder.reopenedAt = new Date();
    workOrder.reopenedBy = req.user._id;
    workOrder.completeDate = null;

    await workOrder.save();
    AuditService.logActivity({ entityType: "work_order", entityId: workOrder._id, action: "reopened", actionDetails: `Work order ${workOrder.workOrderNumber} reopened`, changes: [{ field: "status", oldValue: "closed", newValue: "open" }], buildingId: workOrder.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Work order reopened successfully", {
      workOrder,
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to reopen work order", 500);
  }
};

// Bulk Close Work Orders
exports.bulkCloseWorkOrders = async (req, res) => {
  try {
    const { ids, comments } = req.body; // array of work order IDs + optional comments
    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No work order IDs provided",
      });
    }

    // Team scope: out-of-scope ids are skipped (Admin unscoped); audit only
    // the ids that are actually updated
    const inScopeIds = (
      await WorkOrder.find(
        withScope({ _id: { $in: ids } }, await getWorkOrderScope(req.user)),
      )
        .select("_id")
        .lean()
    ).map((wo) => wo._id);

    const result = await WorkOrder.updateMany(
      { _id: { $in: inScopeIds } },
      {
        $set: {
          status: "closed",
          completeDate: new Date(),
          ...(comments ? { closingComments: comments } : {}),
        },
      },
    );
    AuditService.logMany(inScopeIds.map((woId) => ({ entityType: "work_order", entityId: woId, action: "closed", actionDetails: "Work order closed (bulk close)", performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }))).catch(() => {});

    return res.json({
      success: true,
      message: `${result.modifiedCount} work orders closed successfully`,
    });
  } catch (error) {
    console.error("Bulk close work order error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to close work orders",
    });
  }
};

// ── Reassign Work Order (Admin / OfficeAdmin only) ──────────────────────
exports.reassignWorkOrder = async (req, res) => {
  try {
    const { id } = req.params;
    const { targetType, assignTo } = req.body; // "vendor" | "company"

    if (!["Admin", "OfficeAdmin"].includes(req.user.role)) {
      return sendError(
        res,
        "Only Admin or Office Admin can reassign work orders",
        403,
      );
    }
    if (!["vendor", "company"].includes(targetType)) {
      return sendError(res, "targetType must be 'vendor' or 'company'", 400);
    }
    if (!assignTo) return sendError(res, "assignTo is required", 400);

    if (!(await ensureInScope(req, res, WO_GUARD, id))) return;

    const workOrder = await WorkOrder.findById(id);
    if (!workOrder) return sendError(res, "Work order not found", 404);
    if (workOrder.status === "closed") {
      return sendError(res, "Cannot reassign a closed work order", 400);
    }

    // Owner requests must be approved before any vendor is assigned
    if (workOrder.reviewStatus === "pending_review") {
      return sendError(
        res,
        "Approve this owner request before assigning a vendor.",
        409,
      );
    }

    // Company target must be in scope — re-sending to the current company is allowed
    if (
      targetType === "company" &&
      String(assignTo) !== String(workOrder.assignedCompany || "") &&
      !(await ensureAssignableCompany(req, res, assignTo))
    ) {
      return;
    }

    const defaultStatus = await WODynamicStatus.findOne({ isDefault: true });
    if (!defaultStatus) {
      return sendError(
        res,
        "No default dynamic status set. Please configure one.",
        400,
      );
    }

    await cancelAllReminders(workOrder._id);

    let vendorIdsToNotify = [];

    if (targetType === "vendor") {
      const vendorUser = await User.findOne({
        _id: assignTo,
        role: "Vendor",
        isActive: true,
      });
      if (!vendorUser)
        return sendError(res, "Vendor not found or inactive", 400);

      workOrder.assignmentType = "direct";
      workOrder.assignedCompany = undefined;
      workOrder.vendor = vendorUser._id;
      workOrder.vendorResponses = [];
      vendorIdsToNotify = [vendorUser._id];
    } else {
      const vendorIds = await resolveCompanyVendorIds(assignTo);
      if (vendorIds.length === 0) {
        return sendError(
          res,
          "This company has no active vendor users to assign",
          400,
        );
      }

      workOrder.assignmentType = "company";
      workOrder.assignedCompany = assignTo;
      workOrder.vendor = null;
      workOrder.vendorResponses = vendorIds.map((userId) => ({
        user: userId,
        response: "pending",
      }));
      vendorIdsToNotify = vendorIds;
    }

    workOrder.vendorResponse = "pending";
    workOrder.status = "open";
    workOrder.dynamicStatus = defaultStatus._id;
    workOrder.declinedDate = null;
    workOrder.vendorSeenAt = null;
    workOrder.reassignedAt = new Date();
    workOrder.reassignedBy = req.user._id;

    await workOrder.save();
    AuditService.logActivity({ entityType: "work_order", entityId: workOrder._id, action: "assigned", actionDetails: `Work order ${workOrder.workOrderNumber} reassigned to a ${targetType === "vendor" ? "vendor" : "vendor company"}`, changes: [{ field: targetType === "vendor" ? "vendor" : "assignedCompany", oldValue: null, newValue: assignTo }], buildingId: workOrder.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});
    await notifyVendorAssigned(workOrder, vendorIdsToNotify);

    const populated = await WorkOrder.findById(id)
      .populate("vendor", "companyName technicianName")
      .populate("assignedCompany", "companyName");

    return sendSuccess(res, "Work order reassigned successfully", {
      workOrder: populated,
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to reassign work order", 500);
  }
};

// Create Inspection Request
exports.createInspectionRequest = async (req, res) => {
  try {
    const {
      inspectionType,
      building,
      notes,
      assignedTo,
      keyIssued,
      dueDate,
      inspectionColour,
    } = req.body;

    if (dueDate) {
      validateFutureOrTodayDate(dueDate, "Due date");
    }

    let keyReturn = {
      status: keyIssued ? "pending" : "not_issued",
    };

    // Building / unit (flag OFF → no checks, unit never stored)
    const location = await resolveCreateLocation(req, building, req.body.unit);
    if (!location.ok) return sendError(res, location.message, location.status);

    // Number is taken only after the request is valid
    const inspectionRequest = await createWithSequence(
      InspectionRequest,
      {
        inspectionNumber: PENDING_NUMBER,
        inspectionType,
        building,
        unit: location.unit,
        notes,
        assignedTo: assignedTo || undefined,
        keyIssued: keyIssued || false,
        keyReturn,
        dueDate,
        inspectionColour,
        createdBy: req.user._id,
      },
      {
        sequenceName: "inspection",
        assignNumber: (doc, seq) => {
          doc.inspectionNumber = `I #${seq.toString().padStart(4, "0")}`;
        },
      },
    );
    AuditService.logActivity({ entityType: "inspection_request", entityId: inspectionRequest._id, action: "created", actionDetails: `Inspection request ${inspectionRequest.inspectionNumber} (${inspectionRequest.inspectionType}) created${assignedTo ? " and assigned" : ""}`, buildingId: inspectionRequest.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    //  Send response FIRST — never let notification delay it
    sendSuccess(
      res,
      "Inspection request created successfully",
      { inspectionRequest },
      201,
    );

    //  Fire notification AFTER response — non-blocking
    // assignedTo is the clerk's userId from req.body
    if (assignedTo) {
      try {
        await createNotification({
          user: assignedTo,
          role: "InspectionClerk",
          type: "INSPECTION_REQUEST_ASSIGNED",
          title: "New Inspection Request Assigned",
          message: `Inspection request ${inspectionRequest.inspectionNumber} has been assigned to you.`,
          entityType: "InspectionRequest",
          entityId: inspectionRequest._id,
        });
        // NOTE: createNotification already emits the socket internally,
        // so no need for a separate getIO().emit() call here
      } catch (notifErr) {
        // Log but never crash the request over a notification failure
        console.error("Failed to send inspection notification:", notifErr);
      }
    }
  } catch (err) {
    if (err.name === "ValidationError") {
      return sendError(res, firstValidationMessage(err), 400);
    }
    return sendError(
      res,
      err.message || "Failed to create inspection request",
      500,
    );
  }
};

// Get all inspection requests
exports.getInspectionRequests = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const allowedUserIds = await resolveTeamUserIds(req.user);

    let filter = {};

    // Scope to team
    if (allowedUserIds !== null) {
      filter.$or = [
        { createdBy: { $in: allowedUserIds } },
        { assignedTo: { $in: allowedUserIds } },
      ];
    }

    // InspectionClerk override — they only see their own assigned
    if (req.user.role === "InspectionClerk") {
      filter = { assignedTo: req.user._id };
    }

    const {
      status,
      type,
      user,
      building,
      city,
      portfolio,
      dueDate,
      scheduleDate,
      completeDate,
      search,
    } = req.query;

    // Filter by logged-in user
    // Only show inspection requests assigned to this user
    if (req.user && req.user.role === "InspectionClerk") {
      filter.assignedTo = req.user._id;
    }

    // Existing filters
    if (status && status !== "All") filter.status = status;
    // if (type && type !== "All") filter.inspectionType = type;

    // Updated Filter for Inspection Type (Marketing + Move-out, SAFE)
    if (type && type !== "All") {
      const normalizedType = normalize(type);

      if (normalizedType === "marketing") {
        filter.inspectionType = { $regex: TYPE_MAP.marketing };
      } else if (
        normalizedType === "moveout" ||
        normalizedType === "moveoutinspection"
      ) {
        filter.inspectionType = {
          $regex: TYPE_MAP.moveoutinspection,
        };
      } else {
        // Default exact match (preserves old functionality)
        filter.inspectionType = type;
      }
    }

    if (user && user !== "All") {
      const matchedUsers = await User.find({
        preferredName: toSearchRegex(user),
      }).distinct("_id");
      filter.assignedTo = { $in: matchedUsers };
    }

    if (building && building !== "All")
      filter["building.formData.address"] = toSearchRegex(building);
    if (portfolio && portfolio !== "All")
      filter["building.portfolio.formData.name"] = toSearchRegex(portfolio);

    // Due Date filter
    if (dueDate && dueDate !== "All") {
      const start = new Date(dueDate);
      const end = new Date(dueDate);
      end.setHours(23, 59, 59, 999);

      filter.dueDate = { $gte: start, $lte: end };
    }

    // Schedule Date filter
    if (scheduleDate && scheduleDate !== "All") {
      const start = new Date(scheduleDate);
      const end = new Date(scheduleDate);
      end.setHours(23, 59, 59, 999);
      filter.scheduleDate = { $gte: start, $lte: end };
    }

    // Completed Date filter
    if (completeDate && completeDate !== "All") {
      const start = new Date(completeDate);
      const end = new Date(completeDate);
      end.setHours(23, 59, 59, 999);
      filter.completeDate = { $gte: start, $lte: end };
    }

    if (city && city !== "All") {
      const buildingIdsByCity = await Building.find({
        "formData.city": toSearchRegex(city),
      }).distinct("_id");

      if (filter["building.formData.address"]) {
        // If filtering by address too, intersect buildingIds
        const buildingIdsByAddress = await Building.find({
          "formData.address": filter["building.formData.address"],
        }).distinct("_id");

        filter.building = {
          $in: buildingIdsByCity.filter((id) =>
            buildingIdsByAddress.includes(id),
          ),
        };
        delete filter["building.formData.address"];
      } else {
        filter.building = { $in: buildingIdsByCity };
      }
    }

    let sortQuery = { createdAt: -1 };

    if (req.query.sortBy) {
      const field = req.query.sortBy;
      const direction = req.query.sortOrder === "desc" ? -1 : 1;

      const sortableFields = [
        "inspectionNumber",
        "inspectionType",
        "dueDate",
        "scheduleDate",
      ];

      if (sortableFields.includes(field)) {
        sortQuery = { [field]: direction };
      }

      // Special handling for nested fields
      if (field === "community") {
        sortQuery = { "building.formData.city": direction };
      }

      if (field === "address") {
        sortQuery = { "building.formData.address": direction };
      }
    }

    // Global search
    if (search && search.trim() !== "") {
      const regex = toSearchRegex(search);
      const buildingIds = await Building.find({
        $or: [
          { "formData.address": regex },
          { "formData.fullAddress": regex },
          { buildingAbbreviation: regex },
        ],
      }).distinct("_id");

      // AND with the team scope ($or above) instead of overwriting it
      filter.$and = (filter.$and || []).concat({
        $or: [
          { inspectionNumber: regex },
          { inspectionType: regex },
          { status: regex },
          { "assignedTo.preferredName": regex },
          { building: { $in: buildingIds } },
        ],
      });
    }

    const inspectionRequests = await InspectionRequest.find(filter)
      .populate(UNIT_POPULATE)
      .populate({
        path: "building",
        select:
          "buildingAbbreviation formData.address formData.city formData.address formData.fullAddress portfolio",
        populate: {
          path: "portfolio",
          select: "portfolioAbbreviation formData.name",
        },
      })
      .populate("assignedTo", "preferredName email")
      .populate("createdBy", "preferredName email")
      .sort(sortQuery)
      .skip(skip)
      .limit(limit);

    const total = await InspectionRequest.countDocuments(filter);

    return sendSuccess(res, "Inspection requests fetched successfully", {
      inspectionRequests,
      pagination: { current: page, pages: Math.ceil(total / limit), total },
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch inspection requests",
      500,
    );
  }
};

// Get single Inspection Request
exports.getInspectionRequest = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureInScope(req, res, IR_GUARD, id))) return;

    const inspectionRequest = await InspectionRequest.findById(id)
      .populate(UNIT_POPULATE)
      .populate({
        path: "building",
        select:
          "buildingAbbreviation formData.address formData.city formData.fullAddress portfolio",
        populate: {
          path: "portfolio",
          select: "portfolioAbbreviation formData.name",
        },
      })
      .populate("assignedTo", "preferredName email")
      .populate("createdBy", "preferredName email");

    if (!inspectionRequest) {
      return sendError(res, "Inspection request not found", 404);
    }

    return sendSuccess(res, "Inspection request fetched successfully", {
      inspectionRequest,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch inspection request",
      500,
    );
  }
};

// Get Inspection Requests by Building
exports.getInspectionRequestsByBuilding = async (req, res) => {
  try {
    const {
      buildingId,
      page = 1,
      limit = 10,
      status,
      inspectionType,
      assignedTo,
      dueDate,
    } = req.query;

    if (!buildingId) return sendError(res, "Building ID is required", 400);
    if (!mongoose.isValidObjectId(buildingId)) {
      return sendError(res, "Invalid building id", 400);
    }
    if (!(await isBuildingInScope(req.user, buildingId))) {
      return sendError(res, "Building not found", 404);
    }

    const skip = (page - 1) * limit;
    // Parent → { building: id } (unchanged); unit → unit OR legacy building match
    const filter = await buildBuildingOrUnitMatch(buildingId);

    if (status && status !== "All") filter.status = status;
    if (inspectionType && inspectionType !== "All")
      filter.inspectionType = inspectionType;
    if (assignedTo && assignedTo !== "All") filter.assignedTo = assignedTo;

    if (dueDate && dueDate !== "All") {
      const start = new Date(dueDate);
      const end = new Date(dueDate);
      start.setHours(0, 0, 0, 0);
      end.setHours(23, 59, 59, 999);
      filter.dueDate = { $gte: start, $lte: end };
    }

    const [inspectionRequests, total] = await Promise.all([
      InspectionRequest.find(filter)
        .populate(UNIT_POPULATE)
        .populate({
          path: "building",
          select:
            "buildingAbbreviation formData.city formData.address formData.fullAddress portfolio",
          populate: {
            path: "portfolio",
            select: "portfolioAbbreviation formData.name",
          },
        })
        .populate("assignedTo", "preferredName email")
        .populate("createdBy", "preferredName email")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit)),
      InspectionRequest.countDocuments(filter),
    ]);

    return sendSuccess(res, "Inspection requests fetched successfully", {
      inspectionRequests,
      total,
      page: parseInt(page),
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch inspection requests by building",
      500,
    );
  }
};

// Update Inspection Request
exports.updateInspectionRequest = async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = { ...req.body };

    if (!(await ensureInScope(req, res, IR_GUARD, id))) return;

    if (updateData.dueDate) {
      validateFutureOrTodayDate(updateData.dueDate, "Due date");
    }

    // If scheduleDate is provided, mark status as scheduled
    if (updateData.scheduleDate) {
      updateData.status = "scheduled";
    }

    if (req.body.keyIssued !== undefined) {
      req.body.keyReturn = {
        status: req.body.keyIssued ? "pending" : "not_applicable",
      };
    }

    //  STEP 1: Fetch OLD record BEFORE update to compare assignee
    const oldRequest = await InspectionRequest.findById(id);
    if (!oldRequest) return sendError(res, "Inspection request not found", 404);

    // Building / unit — before the update
    const location = await applyLocationUpdate(req, updateData, oldRequest);
    if (!location.ok) return sendError(res, location.message, location.status);

    //  STEP 2: Check if assignee is actually changing
    const oldAssignedTo = oldRequest.assignedTo?.toString();
    const newAssignedTo = updateData.assignedTo?.toString();
    const assigneeChanged = newAssignedTo && oldAssignedTo !== newAssignedTo;

    //  STEP 3: Do the update
    const inspectionRequest = await InspectionRequest.findByIdAndUpdate(
      id,
      updateData,
      { new: true, runValidators: true },
    );
    AuditService.logActivity({ entityType: "inspection_request", entityId: oldRequest._id, action: assigneeChanged ? "assigned" : updateData.status && updateData.status !== oldRequest.status ? "status_changed" : "updated", actionDetails: `Inspection request ${oldRequest.inspectionNumber} updated`, changes: inspectionRequest ? diffFields(oldRequest, inspectionRequest, IR_AUDIT_FIELDS) : [], buildingId: inspectionRequest?.building || oldRequest.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    // STEP 4: Send response immediately
    sendSuccess(res, "Inspection request updated successfully", {
      inspectionRequest,
    });

    // STEP 5: Fire notification after response if assignee changed
    if (assigneeChanged) {
      // Clerk chats move to the new clerk (never throws, never fails this request)
      clerkChatService.onInspectionRequestReassigned(id, newAssignedTo);
      try {
        await createNotification({
          user: newAssignedTo,
          role: "InspectionClerk",
          type: "INSPECTION_REQUEST_ASSIGNED",
          title: "Inspection Request Assigned",
          message: `Inspection request ${inspectionRequest.inspectionNumber} has been assigned to you.`,
          entityType: "InspectionRequest",
          entityId: inspectionRequest._id,
        });
      } catch (notifErr) {
        console.error("Failed to send reassignment notification:", notifErr);
      }
    }
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to update inspection request",
      500,
    );
  }
};

// Key Return Update for Inspection Request
exports.confirmInspectionKeyReturn = async (req, res) => {
  const { id } = req.params;

  if (!(await ensureInScope(req, res, IR_GUARD, id))) return;

  const inspection = await InspectionRequest.findById(id);
  if (!inspection) return sendError(res, "Inspection not found", 404);

  if (inspection.keyReturn?.status === "returned") {
    return sendError(res, "Key already returned", 400);
  }

  inspection.keyReturn = {
    status: "returned",
    returnedAt: new Date(),
    returnedBy: req.user._id,
  };

  await inspection.save();

  return sendSuccess(res, "Key returned successfully", { inspection });
};

// Bulk Key Return Update for Inspection Requests
exports.bulkConfirmInspectionKeyReturn = async (req, res) => {
  const { ids } = req.body;

  // Team scope: out-of-scope ids are skipped (Admin unscoped)
  await InspectionRequest.updateMany(
    withScope({ _id: { $in: ids } }, await getInspectionScope(req.user)),
    {
      $set: {
        "keyReturn.status": "returned",
        "keyReturn.returnedAt": new Date(),
        "keyReturn.returnedBy": req.user._id,
      },
    },
  );

  return sendSuccess(res, "Keys returned successfully");
};

// Close Inspection Request
exports.closeInspectionRequest = async (req, res) => {
  try {
    const { id } = req.params;
    const { comments } = req.body;

    if (!(await ensureInScope(req, res, IR_GUARD, id, true))) return;

    const inspectionRequest = await InspectionRequest.findById(id);
    if (!inspectionRequest) {
      return res
        .status(404)
        .json({ success: false, message: "Inspection request not found" });
    }

    inspectionRequest.status = "closed";
    inspectionRequest.completeDate = new Date();
    if (comments) inspectionRequest.closingComments = comments;

    await inspectionRequest.save();
    AuditService.logActivity({ entityType: "inspection_request", entityId: inspectionRequest._id, action: "closed", actionDetails: `Inspection request ${inspectionRequest.inspectionNumber} closed${comments ? " with comments" : ""}`, buildingId: inspectionRequest.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return res.json({
      success: true,
      message: "Inspection request closed successfully",
      data: inspectionRequest,
    });
  } catch (error) {
    console.error("Error closing inspection request:", error);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// Bulk Close Inspection Requests
exports.bulkCloseInspectionRequests = async (req, res) => {
  try {
    const { ids, comments } = req.body; // array of inspection request IDs + optional comments
    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No inspection request IDs provided",
      });
    }

    // Team scope: out-of-scope ids are skipped (Admin unscoped); audit only
    // the ids that are actually updated
    const inScopeIds = (
      await InspectionRequest.find(
        withScope({ _id: { $in: ids } }, await getInspectionScope(req.user)),
      )
        .select("_id")
        .lean()
    ).map((ir) => ir._id);

    const result = await InspectionRequest.updateMany(
      { _id: { $in: inScopeIds } },
      {
        $set: {
          status: "closed",
          completeDate: new Date(),
          ...(comments ? { closingComments: comments } : {}),
        },
      },
    );
    AuditService.logMany(inScopeIds.map((irId) => ({ entityType: "inspection_request", entityId: irId, action: "closed", actionDetails: "Inspection request closed (bulk close)", performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }))).catch(() => {});

    return res.json({
      success: true,
      message: `${result.modifiedCount} inspection requests closed successfully`,
    });
  } catch (error) {
    console.error("Bulk close inspection request error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to close inspection requests",
    });
  }
};

// Reopen Inspection request
exports.reopenInspectionRequest = async (req, res) => {
  try {
    const { id } = req.params;
    const { comments } = req.body;

    if (!(await ensureInScope(req, res, IR_GUARD, id))) return;

    const inspection = await InspectionRequest.findById(id);

    if (!inspection) {
      return sendError(res, "Inspection request not found", 404);
    }

    if (inspection.status !== "closed") {
      return sendError(
        res,
        "Only closed inspection requests can be reopened",
        400,
      );
    }

    inspection.status = "pending";
    inspection.completeDate = null;
    inspection.closingComments = null;

    inspection.reopenComments = comments || "";
    inspection.reopenedAt = new Date();
    inspection.reopenedBy = req.user._id;

    await inspection.save();
    AuditService.logActivity({ entityType: "inspection_request", entityId: inspection._id, action: "reopened", actionDetails: `Inspection request ${inspection.inspectionNumber} reopened`, changes: [{ field: "status", oldValue: "closed", newValue: "pending" }], buildingId: inspection.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Inspection request reopened successfully", {
      inspectionRequest: inspection,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to reopen inspection request",
      500,
    );
  }
};

// Delete Inspection Request
exports.deleteInspectionRequest = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureInScope(req, res, IR_GUARD, id))) return;

    const inspectionRequest = await InspectionRequest.findByIdAndDelete(id);

    if (!inspectionRequest)
      return sendError(res, "Inspection request not found", 404);
    AuditService.logActivity({ entityType: "inspection_request", entityId: inspectionRequest._id, action: "deleted", actionDetails: `Inspection request ${inspectionRequest.inspectionNumber} deleted`, buildingId: inspectionRequest.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Inspection request deleted successfully", {
      inspectionRequest,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to delete inspection request",
      500,
    );
  }
};

// Bulk Delete Inspection Requests
exports.bulkDeleteInspectionRequests = async (req, res) => {
  try {
    const { ids } = req.body; // array of inspection request IDs
    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No inspection request IDs provided",
      });
    }

    // Team scope: out-of-scope ids are skipped (Admin unscoped)
    const scopedFilter = withScope(
      { _id: { $in: ids } },
      await getInspectionScope(req.user),
    );

    const found = await InspectionRequest.find(scopedFilter).select("building inspectionNumber").lean().catch(() => []);
    const result = await InspectionRequest.deleteMany(scopedFilter);
    AuditService.logMany(found.map((ir) => ({ entityType: "inspection_request", entityId: ir._id, action: "deleted", actionDetails: `Inspection request ${ir.inspectionNumber} deleted (bulk)`, buildingId: ir.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }))).catch(() => {});

    return res.json({
      success: true,
      message: `${result.deletedCount} inspection requests deleted successfully`,
    });
  } catch (err) {
    console.error("Bulk delete inspection error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to delete inspection requests",
    });
  }
};

// Create Service Agreement
exports.createServiceAgreement = withUploadCleanup(async (req, res) => {
  try {
    // Attachments: count, size and content checks before anything else
    const attachmentPlan = await prepareAttachmentCreate(req);
    if (attachmentPlan.error) return sendError(res, attachmentPlan.error, 400);

    const {
      category,
      building,
      description,
      startDate,
      endDate,

      vendor,
      company,
    } = req.body;
    const recurringSchedule = toNullableEnum(req.body.recurringSchedule);

    if (!startDate || !endDate) {
      return sendError(res, "Start date and end date are required", 400);
    }

    validateFutureOrTodayDate(endDate, "End date");
    if (new Date(endDate) < new Date(startDate)) {
      return sendError(res, "End date cannot be before start date", 400);
    }

    const resolvedCategory = await resolveCategoryName(category);

    const isRecurring = !!recurringSchedule;
    const cycleNumber = isRecurring ? 1 : null;
    const cycleLetter = isRecurring ? cycleNumberToLetters(1) : null; // "a"

    // Pre-generate the _id so a recurring agreement's first cycle can point
    // recurringGroupId at itself in a single create() call.
    const _id = new mongoose.Types.ObjectId();

    // ── Resolve assignment: direct vendor > company pool > unassigned ──
    let assignmentType = "unassigned";
    let vendorResponses = [];
    let resolvedVendor = null;

    if (vendor) {
      if (!(await isValidVendorUser(vendor))) {
        return sendError(res, "Invalid vendor", 400);
      }
      assignmentType = "direct";
      resolvedVendor = vendor;
    } else if (company) {
      if (!(await ensureAssignableCompany(req, res, company))) return;

      assignmentType = "company";
      const vendorIds = await resolveCompanyVendorIds(company);

      if (vendorIds.length === 0) {
        return sendError(
          res,
          "This company has no active vendor users to assign",
          400,
        );
      }

      vendorResponses = vendorIds.map((userId) => ({
        user: userId,
        response: "pending",
      }));
    }

    let nextCycleStartDate;
    if (isRecurring) {
      nextCycleStartDate = computeNextCycleDates(
        startDate,
        endDate,
        recurringSchedule,
      ).startDate;
    }

    // Building / unit (flag OFF → no checks, unit never stored)
    const location = await resolveCreateLocation(req, building, req.body.unit);
    if (!location.ok) return sendError(res, location.message, location.status);

    // Validate → upload file → take number → save
    const serviceAgreement = await createWithSequence(
      ServiceAgreement,
      {
        _id,
        serviceAgreementNumber: PENDING_NUMBER,
        baseAgreementNumber: PENDING_NUMBER,
        recurringGroupId: isRecurring ? _id : undefined,
        cycleNumber,
        cycleLetter,
        nextCycleStartDate,
        category: resolvedCategory,
        building,
        unit: location.unit,
        description,
        startDate,
        endDate,
        recurringSchedule,
        assignmentType,
        assignedCompany: assignmentType === "company" ? company : undefined,
        vendor: resolvedVendor,
        vendorResponses,
        fileUrl: null,
        createdBy: req.user._id,
      },
      {
        sequenceName: "serviceAgreement",
        // Upload only once we know the agreement is valid (no orphan files)
        afterValidate: async (doc) => {
          await applyAttachmentCreate(
            req,
            doc,
            attachmentPlan.files,
            SA_UPLOAD_FOLDER,
          );
        },
        assignNumber: (doc, seq) => {
          const base = `SA #${seq.toString().padStart(4, "0")}`;
          doc.baseAgreementNumber = base;
          doc.serviceAgreementNumber = buildCycleAgreementNumber(
            base,
            cycleLetter,
          );
        },
      },
    );
    // Saved: keep this first — later failures must never delete its files
    req.repairUploadsCommitted = true;
    AuditService.logActivity({ entityType: "service_agreement", entityId: serviceAgreement._id, action: "created", actionDetails: `Service agreement ${serviceAgreement.serviceAgreementNumber} created (${serviceAgreement.category}${serviceAgreement.recurringSchedule ? `, ${serviceAgreement.recurringSchedule}` : ""})`, buildingId: serviceAgreement.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    sendSuccess(
      res,
      "Service agreement created successfully",
      { serviceAgreement },
      201,
    );

    // ── Notify AFTER response ────────────────────────────────────────
    if (assignmentType === "direct" && vendor) {
      await notifyVendorAssignedSA(serviceAgreement, [vendor]);
    } else if (assignmentType === "company") {
      const vendorIds = vendorResponses.map((v) => v.user);
      await notifyVendorAssignedSA(serviceAgreement, vendorIds);
    }
    // assignmentType === "unassigned" → no notification, nothing to do
  } catch (err) {
    if (err.name === "ValidationError") {
      return sendError(res, firstValidationMessage(err), 400);
    }
    return sendError(
      res,
      err.message || "Failed to create service agreement",
      500,
    );
  }
});

// Shared fan-out notifier for Service Agreements (mirrors notifyVendorAssigned for WorkOrder)
async function notifyVendorAssignedSA(serviceAgreement, vendorIds) {
  await Promise.all(
    vendorIds.map((vendorId) =>
      createNotification({
        user: vendorId,
        role: "Vendor",
        type: "SERVICE_AGREEMENT_ASSIGNED",
        title: "New Service Agreement Available",
        message: `A new service agreement (${serviceAgreement.serviceAgreementNumber}) is available. Please Accept or Decline.`,
        entityType: "ServiceAgreement",
        entityId: serviceAgreement._id,
      }),
    ),
  );

  const io = getIO();
  vendorIds.forEach((vendorId) => {
    io.to(`user:${vendorId.toString()}`).emit("vendor:new-service-agreement", {
      serviceAgreementId: serviceAgreement._id,
      serviceAgreementNumber: serviceAgreement.serviceAgreementNumber,
    });
  });
}

// Get all service agreements
exports.getServiceAgreements = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const allowedUserIds = await resolveTeamUserIds(req.user);

    let filter = {};

    if (allowedUserIds !== null) {
      filter.createdBy = { $in: allowedUserIds };
      // Service agreements don't have assignedTo — createdBy is enough
    }

    const {
      dueDate,
      category,
      company,
      vendor,
      building,
      portfolio,
      vendorStatus,
      search,
    } = req.query;

    //  Due Date
    if (dueDate && dueDate !== "All") {
      const start = new Date(dueDate);
      const end = new Date(dueDate);
      end.setHours(23, 59, 59, 999);

      filter.startDate = { $gte: start, $lte: end };
    }

    //  Category
    if (category && category !== "All") {
      filter.category = category; // expecting categoryId
    }

    if (company && company !== "All") {
      const companyScope = await buildCompanyScopeFilter(company);
      filter.$and = (filter.$and || []).concat(companyScope);
    } else if (vendor && vendor !== "All") {
      filter.vendor = vendor;
    }

    //  Vendor
    if (vendor && vendor !== "All") {
      filter.vendor = vendor; // expecting vendorId
    }

    //  Vendor Status (via User collection lookup)
    if (vendorStatus && vendorStatus !== "All") {
      const vendorIds = await User.find({ status: vendorStatus }).distinct(
        "_id",
      );
      filter.vendor = { $in: vendorIds };
    }

    // Building
    if (building && building !== "All") {
      filter.building = building; // expecting buildingId
    }

    // Portfolio (via Building lookup)
    if (portfolio && portfolio !== "All") {
      const buildingIds = await Building.find({
        portfolio: portfolio,
      }).distinct("_id");
      filter.building = { $in: buildingIds };
    }

    // Global Search
    if (search && search.trim() !== "") {
      const regex = toSearchRegex(search);

      // Find buildings that match search
      const buildingIds = await Building.find({
        $or: [
          { "formData.address": regex },
          { "formData.fullAddress": regex },
          { buildingAbbreviation: regex },
        ],
      }).distinct("_id");

      // Find vendors that match search
      const vendorIds = await User.find({
        $or: [{ companyName: regex }, { technicianName: regex }],
      }).distinct("_id");

      filter.$or = [
        { serviceAgreementNumber: regex },
        { description: regex },
        { building: { $in: buildingIds } },
        { vendor: { $in: vendorIds } },
      ];
    }

    // Query with population
    const serviceAgreements = await ServiceAgreement.find(filter)
      .populate(UNIT_POPULATE)
      .populate({
        path: "building",
        select:
          "buildingAbbreviation formData.city formData.address formData.fullAddress portfolio",
        populate: {
          path: "portfolio",
          select: "portfolioAbbreviation formData.name",
        },
      })
      .populate({
        path: "vendor",
        select: "technicianName email company",
        populate: { path: "company", select: "companyName" },
      })
      .populate("assignedCompany", "companyName")
      .populate("createdBy", "preferredName email")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const serviceAgreementsWithCategory = await Promise.all(
      serviceAgreements.map(async (sa) => {
        const doc = withNormalizedAttachments(sa.toObject());
        doc.category = await resolveCategoryName(doc.category);
        return doc;
      }),
    );

    const total = await ServiceAgreement.countDocuments(filter);

    return sendSuccess(res, "Service agreements fetched successfully", {
      serviceAgreements: serviceAgreementsWithCategory,
      pagination: {
        current: page,
        pages: Math.ceil(total / limit),
        total,
      },
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch service agreements",
      500,
    );
  }
};

// Get Service Agreement by ID
exports.getServiceAgreementById = async (req, res) => {
  try {
    const { id } = req.params;

    // Internal users: team scope (vendors keep their own check below)
    if (
      req.user.role !== "Vendor" &&
      !(await ensureInScope(req, res, SA_GUARD, id))
    )
      return;

    const serviceAgreement = await ServiceAgreement.findById(id)
      .populate(UNIT_POPULATE)
      .populate({
        path: "building",
        select:
          "buildingAbbreviation formData.city formData.address formData.fullAddress formData.buildingName portfolio status",
        populate: {
          path: "portfolio",
          select: "portfolioAbbreviation formData.name",
        },
      })
      .populate({
        path: "vendor",
        select: "technicianName email company",
        populate: { path: "company", select: "companyName" },
      })
      .populate("assignedCompany", "companyName")
      .populate("createdBy", "preferredName email");

    if (!serviceAgreement) {
      return sendError(res, "Service agreement not found", 404);
    }

    if (req.user.role === "Vendor") {
      const vendorId = req.user._id.toString();
      const isDirectVendor =
        serviceAgreement.vendor?._id?.toString() === vendorId;
      const isInvitedVendor = serviceAgreement.vendorResponses?.some(
        (r) => r.user.toString() === vendorId,
      );
      if (!isDirectVendor && !isInvitedVendor) {
        return sendError(
          res,
          "You do not have access to this service agreement",
          403,
        );
      }
    }

    let categoryName = null;
    let categoryId = null;

    if (serviceAgreement.category) {
      if (mongoose.Types.ObjectId.isValid(serviceAgreement.category)) {
        // Stored as ObjectId string
        const cat = await Category.findById(serviceAgreement.category).select(
          "name",
        );
        categoryName = cat?.name || null;
        categoryId = serviceAgreement.category;
      } else {
        // Stored as plain name string (legacy)
        categoryName = serviceAgreement.category;
        // Try to find the _id so FE can pre-select it in the edit modal
        const cat = await Category.findOne({
          name: serviceAgreement.category,
        }).select("_id name");
        categoryId = cat?._id?.toString() || null;
      }
    }

    return sendSuccess(res, "Service agreement fetched successfully", {
      serviceAgreement: {
        ...withNormalizedAttachments(
          withVendorAttachmentAccess(
            req.user,
            serviceAgreement.toObject(),
            "serviceAgreement",
          ),
        ),
        categoryName,
        categoryId,
      },
    });
  } catch (err) {
    console.error("getServiceAgreementById error:", err.message);
    return sendError(
      res,
      err.message || "Failed to fetch service agreement",
      500,
    );
  }
};

// Get Service Agreements by Building
exports.getServiceAgreementsByBuilding = async (req, res) => {
  try {
    const {
      buildingId,
      page = 1,
      limit = 10,
      status,
      company,
      vendor,
      category,
      dueDate,
    } = req.query;

    if (!buildingId) return sendError(res, "Building ID is required", 400);
    if (!mongoose.isValidObjectId(buildingId)) {
      return sendError(res, "Invalid building id", 400);
    }
    if (!(await isBuildingInScope(req.user, buildingId))) {
      return sendError(res, "Building not found", 404);
    }

    const hasCompanyFilter = company && company !== "All";
    if (hasCompanyFilter && !mongoose.isValidObjectId(company)) {
      return sendError(res, "Invalid company id", 400);
    }

    const skip = (page - 1) * limit;
    // Parent → { building: id } (unchanged); unit → unit OR legacy building match
    const filter = await buildBuildingOrUnitMatch(buildingId);

    if (status && status !== "All") filter.status = status;
    // Company (pool or a vendor of the company); vendor kept as fallback
    if (hasCompanyFilter) {
      const companyScope = await buildCompanyScopeFilter(company);
      filter.$and = (filter.$and || []).concat(companyScope);
    } else if (vendor && vendor !== "All") {
      filter.vendor = vendor;
    }
    if (category && category !== "All") filter.category = category;

    if (dueDate && dueDate !== "All") {
      const start = new Date(dueDate);
      const end = new Date(dueDate);
      start.setHours(0, 0, 0, 0);
      end.setHours(23, 59, 59, 999);
      filter.startDate = { $gte: start, $lte: end };
    }

    const [serviceAgreements, total] = await Promise.all([
      ServiceAgreement.find(filter)
        .populate(UNIT_POPULATE)
        .populate({
          path: "building",
          select:
            "buildingAbbreviation formData.city formData.address formData.fullAddress portfolio",
          populate: {
            path: "portfolio",
            select: "portfolioAbbreviation formData.name",
          },
        })
        .populate({
          path: "vendor",
          select: "technicianName email company",
          populate: { path: "company", select: "companyName" },
        })
        .populate("assignedCompany", "companyName")
        .populate("category", "name")
        .populate("createdBy", "preferredName email")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit)),
      ServiceAgreement.countDocuments(filter),
    ]);

    return sendSuccess(res, "Service agreements fetched successfully", {
      serviceAgreements: serviceAgreements.map(withNormalizedAttachments),
      total,
      page: parseInt(page),
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch service agreements by building",
      500,
    );
  }
};

// Get Service Agreement Summary for Reassign
exports.getServiceAgreementReassignSummary = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureInScope(req, res, SA_GUARD, id))) return;

    const sa = await ServiceAgreement.findById(id)
      .select("serviceAgreementNumber category building unit status description")
      .populate({
        path: "building",
        select: "buildingAbbreviation formData.address",
      })
      .populate(UNIT_POPULATE)
      .lean();

    if (!sa) return sendError(res, "Service agreement not found", 404);

    return sendSuccess(res, "Service agreement summary fetched", {
      serviceAgreement: {
        _id: sa._id,
        serviceAgreementNumber: sa.serviceAgreementNumber,
        category: sa.category,
        description: sa.description || "—",
        address: sa.building?.formData?.address || "—",
        status: sa.status,
        unit: sa.unit || null,
      },
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch service agreement summary",
      500,
    );
  }
};

// Vendor Accept Service Agreement
exports.vendorAcceptServiceAgreement = async (req, res) => {
  try {
    const { id } = req.params;
    const vendorId = req.user._id;

    const sa = await ServiceAgreement.findById(id);
    if (!sa) return sendError(res, "Service agreement not found", 404);

    if (sa.assignmentType === "direct") {
      if (!sa.vendor || sa.vendor.toString() !== vendorId.toString()) {
        return sendError(
          res,
          "You are not allowed to accept this service agreement",
          403,
        );
      }
      if (sa.vendorResponse !== "pending") {
        return sendError(res, "Service agreement already responded", 400);
      }
      sa.vendorResponse = "accepted";
      await sa.save();
      AuditService.logActivity({ entityType: "service_agreement", entityId: sa._id, action: "accepted", actionDetails: `Service agreement ${sa.serviceAgreementNumber} accepted by vendor`, buildingId: sa.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});
      await resolveNotificationsForEntity(
        sa._id,
        "SERVICE_AGREEMENT_ASSIGNED",
        {
          userId: vendorId,
        },
      );
      return sendSuccess(res, "Service agreement accepted", {
        serviceAgreement: withVendorAttachmentAccess(
          req.user,
          sa,
          "serviceAgreement",
        ),
      });
    }

    const invited = sa.vendorResponses?.find(
      (r) => r.user.toString() === vendorId.toString(),
    );
    if (!invited) {
      return sendError(
        res,
        "You are not invited to respond to this service agreement",
        403,
      );
    }
    if (invited.response !== "pending") {
      return sendError(
        res,
        "You have already responded to this service agreement",
        400,
      );
    }

    const claimed = await ServiceAgreement.findOneAndUpdate(
      {
        _id: id,
        vendor: null,
        vendorResponses: {
          $elemMatch: { user: vendorId, response: "pending" },
        },
      },
      {
        $set: {
          vendor: vendorId,
          vendorResponse: "accepted",
          "vendorResponses.$.response": "accepted",
          "vendorResponses.$.respondedAt": new Date(),
        },
      },
      { new: true },
    );

    if (!claimed) {
      return sendError(
        res,
        "This service agreement has already been accepted by another team member",
        409,
      );
    }
    AuditService.logActivity({ entityType: "service_agreement", entityId: claimed._id, action: "accepted", actionDetails: `Service agreement ${claimed.serviceAgreementNumber} accepted by vendor`, buildingId: claimed.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    const otherVendorIds = claimed.vendorResponses
      .filter(
        (r) =>
          r.user.toString() !== vendorId.toString() && r.response === "pending",
      )
      .map((r) => r.user);

    if (otherVendorIds.length > 0) {
      await ServiceAgreement.updateOne(
        { _id: id },
        {
          $set: {
            "vendorResponses.$[elem].response": "superseded",
            "vendorResponses.$[elem].respondedAt": new Date(),
          },
        },
        {
          arrayFilters: [
            {
              "elem.user": { $in: otherVendorIds },
              "elem.response": "pending",
            },
          ],
        },
      );

      const io = getIO();
      otherVendorIds.forEach((otherId) => {
        io.to(`user:${otherId.toString()}`).emit(
          "vendor:service-agreement-claimed",
          { serviceAgreementId: id },
        );
      });
    }

    await resolveNotificationsForEntity(
      claimed._id,
      "SERVICE_AGREEMENT_ASSIGNED",
    );

    return sendSuccess(res, "Service agreement accepted", {
      serviceAgreement: withVendorAttachmentAccess(
        req.user,
        claimed,
        "serviceAgreement",
      ),
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to accept service agreement",
      500,
    );
  }
};

// Vendor Decline Service Agreement
exports.vendorDeclineServiceAgreement = async (req, res) => {
  try {
    const { id } = req.params;
    const vendorId = req.user._id;

    const sa = await ServiceAgreement.findById(id);
    if (!sa) return sendError(res, "Service agreement not found", 404);

    if (sa.assignmentType === "direct") {
      if (!sa.vendor || sa.vendor.toString() !== vendorId.toString()) {
        return sendError(
          res,
          "You are not allowed to decline this service agreement",
          403,
        );
      }
      if (sa.vendorResponse !== "pending") {
        return sendError(res, "Service agreement already responded", 400);
      }
      sa.vendorResponse = "declined";
      sa.declinedDate = new Date();
      await sa.save();
      AuditService.logActivity({ entityType: "service_agreement", entityId: sa._id, action: "declined", actionDetails: `Service agreement ${sa.serviceAgreementNumber} declined by vendor`, buildingId: sa.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});
      await resolveNotificationsForEntity(
        sa._id,
        "SERVICE_AGREEMENT_ASSIGNED",
        {
          userId: vendorId,
        },
      );
      return sendSuccess(res, "Service agreement declined", {
        serviceAgreement: withVendorAttachmentAccess(
          req.user,
          sa,
          "serviceAgreement",
        ),
      });
    }

    const invited = sa.vendorResponses?.find(
      (r) => r.user.toString() === vendorId.toString(),
    );
    if (!invited)
      return sendError(
        res,
        "You are not invited to respond to this service agreement",
        403,
      );
    if (invited.response !== "pending") {
      return sendError(
        res,
        "You have already responded to this service agreement",
        400,
      );
    }

    const updated = await ServiceAgreement.findOneAndUpdate(
      {
        _id: id,
        vendorResponses: {
          $elemMatch: { user: vendorId, response: "pending" },
        },
      },
      {
        $set: {
          "vendorResponses.$.response": "declined",
          "vendorResponses.$.respondedAt": new Date(),
        },
      },
      { new: true },
    );

    // Own entry answered or superseded in the meantime
    if (!updated) {
      return sendError(
        res,
        "You have already responded to this service agreement",
        400,
      );
    }

    const allDeclined = updated.vendorResponses.every(
      (r) => r.response === "declined",
    );
    AuditService.logActivity({ entityType: "service_agreement", entityId: updated._id, action: "declined", actionDetails: `Service agreement ${updated.serviceAgreementNumber} ${allDeclined ? "declined by all invited vendors" : "declined by one invited vendor"}`, buildingId: updated.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});
    if (allDeclined) {
      updated.vendorResponse = "declined";
      updated.declinedDate = new Date();
      await updated.save();

      await notifyInternalUsers({
        eventType: "SERVICE_AGREEMENT_ALL_VENDORS_DECLINED",
        title: "Service Agreement Declined by All Vendors",
        message: `No vendor at the assigned company accepted ${updated.serviceAgreementNumber}. Please reassign.`,
        entityType: "ServiceAgreement",
        entityId: updated._id,
      }).catch(console.error);
    }

    await resolveNotificationsForEntity(
      updated._id,
      "SERVICE_AGREEMENT_ASSIGNED",
      { userId: vendorId },
    );

    return sendSuccess(res, "Service agreement declined", {
      serviceAgreement: withVendorAttachmentAccess(
        req.user,
        updated,
        "serviceAgreement",
      ),
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to decline service agreement",
      500,
    );
  }
};

// Get Vendor Assigned Service Agreements (mirrors getVendorWorkOrders, no dynamicStatus/keyReturn)
exports.getVendorServiceAgreements = async (req, res) => {
  try {
    const vendorId = req.user._id;
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;
    const skip = (page - 1) * limit;
    const {
      tab,
      category,
      search,
      sortBy,
      sortOrder = "asc",
      dueDate,
      completedDate,
      declinedStartDate,
      declinedEndDate,
      dynamicStatus,
    } = req.query;

    if (dynamicStatus && dynamicStatus !== "All" && dynamicStatus !== "") {
      return sendSuccess(res, "Vendor service agreements fetched", {
        serviceAgreements: [],
        pagination: { current: 1, pages: 0, total: 0 },
      });
    }

    let filter = {
      $or: [
        { vendor: vendorId },
        {
          vendorResponses: {
            $elemMatch: { user: vendorId, response: "pending" },
          },
        },
      ],
    };

    if (req.query.vendorResponse === "pending") {
      filter.vendorResponse = "pending";
      filter.status = "open";
    }

    if (!req.query.vendorResponse) {
      if (tab === "Pending") {
        filter.status = "open";
        filter.vendorResponse = "accepted";
      } else if (tab === "Completed") {
        filter.status = "closed";
      } else if (tab === "Declined") {
        filter.vendorResponse = "declined";
      }
    }

    if (category && category !== "All") {
      let categoryName = null;

      if (category.startsWith("sa:")) {
        categoryName = category.slice(3);
      } else {
        const catDoc = await Category.findById(category).select("name").lean();
        categoryName = catDoc ? catDoc.name : null;
      }

      filter.category = categoryName
        ? { $regex: `^${escapeRegex(categoryName)}$`, $options: "i" }
        : "__no_match__";
    }

    if (dueDate) {
      const start = new Date(dueDate);
      start.setHours(0, 0, 0, 0);
      const end = new Date(dueDate);
      end.setHours(23, 59, 59, 999);
      filter.startDate = { $gte: start, $lte: end };
    }

    // Completed Date filter → ServiceAgreement.closedAt ──
    if (completedDate) {
      const start = new Date(completedDate);
      start.setHours(0, 0, 0, 0);
      const end = new Date(completedDate);
      end.setHours(23, 59, 59, 999);
      filter.closedAt = { $gte: start, $lte: end };
    }

    //  Declined Date range filter → ServiceAgreement.declinedDate ──
    if (declinedStartDate || declinedEndDate) {
      filter.declinedDate = {};
      if (declinedStartDate) {
        filter.declinedDate.$gte = new Date(declinedStartDate);
      }
      if (declinedEndDate) {
        const end = new Date(declinedEndDate);
        end.setHours(23, 59, 59, 999);
        filter.declinedDate.$lte = end;
      }
    }

    if (search && search.trim() !== "") {
      const regex = toSearchRegex(search);
      const buildingIds = await Building.find({
        $or: [
          { "formData.address": regex },
          { "formData.fullAddress": regex },
          { buildingAbbreviation: regex },
        ],
      }).distinct("_id");
      if (buildingIds.length === 0) {
        return sendSuccess(res, "Vendor service agreements fetched", {
          serviceAgreements: [],
          pagination: { current: 1, pages: 0, total: 0 },
        });
      }
      filter.building = { $in: buildingIds };
    }

    const sortQuery = sortBy
      ? { [sortBy]: sortOrder === "asc" ? 1 : -1 }
      : { createdAt: -1 };

    const serviceAgreements = await ServiceAgreement.find(filter)
      .populate(
        "building",
        "formData.address formData.fullAddress formData.city buildingAbbreviation status",
      )
      .populate(UNIT_POPULATE)
      .sort(sortQuery)
      .skip(skip)
      .limit(limit);

    const total = await ServiceAgreement.countDocuments(filter);

    if (req.query.vendorResponse === "pending") {
      await ServiceAgreement.updateMany(
        {
          "vendorResponses.user": vendorId,
          "vendorResponses.response": "pending",
          "vendorResponses.seenAt": null,
        },
        { $set: { "vendorResponses.$[elem].seenAt": new Date() } },
        {
          arrayFilters: [{ "elem.user": vendorId, "elem.response": "pending" }],
        },
      );
    }

    return sendSuccess(res, "Vendor service agreements fetched", {
      serviceAgreements: serviceAgreements.map((sa) =>
        withVendorAttachmentAccess(req.user, sa, "serviceAgreement"),
      ),
      pagination: { current: page, pages: Math.ceil(total / limit), total },
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch vendor service agreements",
      500,
    );
  }
};

// Count new Service Agreements assigned to vendor
exports.getVendorNewServiceAgreementCount = async (req, res) => {
  try {
    const vendorId = req.user._id;
    const count = await ServiceAgreement.countDocuments({
      status: "open",
      $or: [
        { vendor: vendorId, vendorResponse: "pending", vendorSeenAt: null },
        {
          vendorResponses: {
            $elemMatch: { user: vendorId, response: "pending", seenAt: null },
          },
        },
      ],
    });
    return sendSuccess(res, "New service agreement count fetched", { count });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch count", 500);
  }
};

// Update Service Agreement
exports.updateServiceAgreement = withUploadCleanup(async (req, res) => {
  try {
    const { id } = req.params;
    // Attachments / fileUrl only change through the attachment plan below
    const updateData = stripAttachmentFields({ ...req.body });

    if (!(await ensureInScope(req, res, SA_GUARD, id))) return;

    // Empty recurring schedule from the edit form means "no schedule"
    if ("recurringSchedule" in updateData) {
      updateData.recurringSchedule = toNullableEnum(
        updateData.recurringSchedule,
      );
    }

    const serviceAgreement = await ServiceAgreement.findById(id);
    if (!serviceAgreement)
      return sendError(res, "Service agreement not found", 404);

    // Building / unit — before any file side effect and both update branches
    const location = await applyLocationUpdate(
      req,
      updateData,
      serviceAgreement,
    );
    if (!location.ok) return sendError(res, location.message, location.status);

    if (updateData.startDate || updateData.endDate) {
      if (updateData.endDate) {
        validateFutureOrTodayDate(updateData.endDate, "End date");
      }

      const effectiveStart = new Date(
        updateData.startDate || serviceAgreement.startDate,
      );
      const effectiveEnd = new Date(
        updateData.endDate || serviceAgreement.endDate,
      );
      if (effectiveEnd < effectiveStart) {
        return sendError(res, "End date cannot be before start date", 400);
      }
    }

    if (updateData.category) {
      updateData.category = await resolveCategoryName(updateData.category);
    }

    // Attachments: work out keep / remove / replace / add (no side effects yet)
    const attachmentPlan = await prepareAttachmentUpdate(serviceAgreement, req);
    if (attachmentPlan.error) return sendError(res, attachmentPlan.error, 400);
    // Uploads happen right before the save; removed files are deleted after it
    const applyAttachments = async () => {
      if (!attachmentPlan.changed) return;
      Object.assign(
        updateData,
        await applyAttachmentUpdate(req, attachmentPlan, SA_UPLOAD_FOLDER),
      );
    };

    const incomingCompany = updateData.company;
    const currentCompany = serviceAgreement.assignedCompany?.toString();
    const companyChanged =
      incomingCompany && incomingCompany !== currentCompany;

    delete updateData.company;
    delete updateData.vendor;

    if (companyChanged) {
      if (!["Admin", "OfficeAdmin"].includes(req.user.role)) {
        return sendError(
          res,
          "Only Admin or Office Admin can reassign the vendor company",
          403,
        );
      }

      if (!(await ensureAssignableCompany(req, res, incomingCompany))) return;

      const vendorIds = await resolveCompanyVendorIds(incomingCompany);
      if (vendorIds.length === 0) {
        return sendError(
          res,
          "This company has no active vendor users to assign",
          400,
        );
      }

      updateData.assignmentType = "company";
      updateData.assignedCompany = incomingCompany;
      updateData.vendor = null;
      updateData.vendorResponses = vendorIds.map((userId) => ({
        user: userId,
        response: "pending",
      }));
      updateData.vendorResponse = "pending";
      updateData.declinedDate = null;
      updateData.vendorSeenAt = null;
      updateData.reassignedAt = new Date();
      updateData.reassignedBy = req.user._id;
      updateData.awaitingCycleRouting = false;

      await applyAttachments();
      const updated = await ServiceAgreement.findByIdAndUpdate(id, updateData, {
        new: true,
        runValidators: true,
      }).populate("assignedCompany", "companyName");
      await finishAttachmentUpdate(req, attachmentPlan, !!updated);
      AuditService.logActivity({ entityType: "service_agreement", entityId: serviceAgreement._id, action: "assigned", actionDetails: `Service agreement ${serviceAgreement.serviceAgreementNumber} reassigned to ${updated?.assignedCompany?.companyName || "a vendor company"}`, changes: updated ? diffFields(serviceAgreement, updated, SA_AUDIT_FIELDS) : [], buildingId: updated?.building || serviceAgreement.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

      await Promise.all(
        vendorIds.map((vendorId) =>
          createNotification({
            user: vendorId,
            role: "Vendor",
            type: "SERVICE_AGREEMENT_ASSIGNED",
            title: "Service Agreement Assigned to You",
            message: `Service agreement ${updated.serviceAgreementNumber} has been assigned. Please Accept or Decline.`,
            entityType: "ServiceAgreement",
            entityId: updated._id,
          }),
        ),
      ).catch(console.error);

      return sendSuccess(
        res,
        "Service agreement updated and reassigned successfully",
        { serviceAgreement: updated },
      );
    }

    await applyAttachments();
    const updated = await ServiceAgreement.findByIdAndUpdate(id, updateData, {
      new: true,
      runValidators: true,
    });
    await finishAttachmentUpdate(req, attachmentPlan, !!updated);
    AuditService.logActivity({ entityType: "service_agreement", entityId: serviceAgreement._id, action: "updated", actionDetails: `Service agreement ${serviceAgreement.serviceAgreementNumber} updated`, changes: updated ? diffFields(serviceAgreement, updated, SA_AUDIT_FIELDS) : [], buildingId: updated?.building || serviceAgreement.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Service agreement updated successfully", {
      serviceAgreement: updated,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to update service agreement",
      500,
    );
  }
});

// Delete Service Agreement
exports.deleteServiceAgreement = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureInScope(req, res, SA_GUARD, id))) return;

    const serviceAgreement = await ServiceAgreement.findByIdAndDelete(id);

    if (!serviceAgreement)
      return sendError(res, "Service agreement not found", 404);
    AuditService.logActivity({ entityType: "service_agreement", entityId: serviceAgreement._id, action: "deleted", actionDetails: `Service agreement ${serviceAgreement.serviceAgreementNumber} deleted`, buildingId: serviceAgreement.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    await deleteStoredFiles(serviceAgreement);

    await ServiceAgreement.findByIdAndDelete(id);

    return sendSuccess(res, "Service agreement deleted successfully", {
      serviceAgreement,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to delete service agreement",
      500,
    );
  }
};

// Bulk Delete Service Agreements
exports.bulkDeleteServiceAgreements = async (req, res) => {
  try {
    const { ids } = req.body;
    if (!ids?.length)
      return sendError(res, "No service agreement IDs provided", 400);

    // Team scope: out-of-scope ids are skipped (Admin unscoped)
    const scopedFilter = withScope(
      { _id: { $in: ids } },
      await getServiceAgreementScope(req.user),
    );

    const agreements = await ServiceAgreement.find(scopedFilter);
    for (const sa of agreements) {
      await deleteStoredFiles(sa);
    }

    const result = await ServiceAgreement.deleteMany(scopedFilter);
    AuditService.logMany(agreements.map((sa) => ({ entityType: "service_agreement", entityId: sa._id, action: "deleted", actionDetails: `Service agreement ${sa.serviceAgreementNumber} deleted (bulk)`, buildingId: sa.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }))).catch(() => {});
    return sendSuccess(
      res,
      `${result.deletedCount} service agreements deleted successfully`,
    );
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to bulk delete service agreements",
      500,
    );
  }
};

// Close Service Agreement
exports.closeServiceAgreement = async (req, res) => {
  try {
    const { id } = req.params;
    const { comments } = req.body;

    if (!(await ensureInScope(req, res, SA_GUARD, id, true))) return;

    const serviceAgreement = await ServiceAgreement.findById(id);
    if (!serviceAgreement) {
      return res
        .status(404)
        .json({ success: false, message: "Service agreement not found" });
    }

    serviceAgreement.status = "closed";
    serviceAgreement.closedAt = new Date();
    if (comments) {
      serviceAgreement.closingComments = comments;
    }

    await serviceAgreement.save();
    AuditService.logActivity({ entityType: "service_agreement", entityId: serviceAgreement._id, action: "closed", actionDetails: `Service agreement ${serviceAgreement.serviceAgreementNumber} closed${comments ? " with comments" : ""}`, buildingId: serviceAgreement.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    res.json({
      success: true,
      message: "Service agreement closed successfully",
      data: serviceAgreement,
    });
  } catch (error) {
    console.error("Error closing service agreement:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// Bulk Close Service Agreements
exports.bulkCloseServiceAgreements = async (req, res) => {
  try {
    const { ids, comments } = req.body; // array of service agreement IDs + optional comments
    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No service agreement IDs provided",
      });
    }

    // Team scope: out-of-scope ids are skipped (Admin unscoped); audit only
    // the ids that are actually updated
    const inScopeIds = (
      await ServiceAgreement.find(
        withScope(
          { _id: { $in: ids } },
          await getServiceAgreementScope(req.user),
        ),
      )
        .select("_id")
        .lean()
    ).map((sa) => sa._id);

    const result = await ServiceAgreement.updateMany(
      { _id: { $in: inScopeIds } },
      {
        $set: {
          status: "closed",
          closedAt: new Date(),
          ...(comments ? { closingComments: comments } : {}),
        },
      },
    );
    AuditService.logMany(inScopeIds.map((saId) => ({ entityType: "service_agreement", entityId: saId, action: "closed", actionDetails: "Service agreement closed (bulk close)", performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }))).catch(() => {});

    return res.json({
      success: true,
      message: `${result.modifiedCount} service agreements closed successfully`,
    });
  } catch (error) {
    console.error("Bulk close service agreement error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to close service agreements",
    });
  }
};

// Reopen Service Agreement
exports.reopenServiceAgreement = async (req, res) => {
  try {
    const { id } = req.params;
    const { comments } = req.body;

    if (!(await ensureInScope(req, res, SA_GUARD, id))) return;

    const serviceAgreement = await ServiceAgreement.findById(id);

    if (!serviceAgreement) {
      return sendError(res, "Service agreement not found", 404);
    }

    if (serviceAgreement.status !== "closed") {
      return sendError(
        res,
        "Only closed service agreements can be reopened",
        400,
      );
    }

    serviceAgreement.status = "open";
    serviceAgreement.closedAt = null;
    serviceAgreement.closingComments = null;

    serviceAgreement.reopenComments = comments || "";
    serviceAgreement.reopenedAt = new Date();
    serviceAgreement.reopenedBy = req.user._id;

    await serviceAgreement.save();
    AuditService.logActivity({ entityType: "service_agreement", entityId: serviceAgreement._id, action: "reopened", actionDetails: `Service agreement ${serviceAgreement.serviceAgreementNumber} reopened`, changes: [{ field: "status", oldValue: "closed", newValue: "open" }], buildingId: serviceAgreement.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    return sendSuccess(res, "Service agreement reopened successfully", {
      serviceAgreement,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to reopen service agreement",
      500,
    );
  }
};

// ── Reassign Service Agreement (Admin / OfficeAdmin only) ───────────────
exports.reassignServiceAgreement = async (req, res) => {
  try {
    const { id } = req.params;
    const { targetType, assignTo } = req.body;

    if (!["Admin", "OfficeAdmin"].includes(req.user.role)) {
      return sendError(
        res,
        "Only Admin or Office Admin can reassign service agreements",
        403,
      );
    }
    if (!["vendor", "company"].includes(targetType)) {
      return sendError(res, "targetType must be 'vendor' or 'company'", 400);
    }
    if (!assignTo) return sendError(res, "assignTo is required", 400);

    if (!(await ensureInScope(req, res, SA_GUARD, id))) return;

    const sa = await ServiceAgreement.findById(id);
    if (!sa) return sendError(res, "Service agreement not found", 404);
    if (sa.status === "closed") {
      return sendError(res, "Cannot reassign a closed service agreement", 400);
    }

    let vendorIdsToNotify = [];

    if (targetType === "vendor") {
      const vendorUser = await User.findOne({
        _id: assignTo,
        role: "Vendor",
        isActive: true,
      });
      if (!vendorUser)
        return sendError(res, "Vendor not found or inactive", 400);

      sa.assignmentType = "direct";
      sa.assignedCompany = undefined;
      sa.vendor = vendorUser._id;
      sa.vendorResponses = [];
      vendorIdsToNotify = [vendorUser._id];
    } else {
      // Company target must be in scope — re-sending to the current company is allowed
      if (
        String(assignTo) !== String(sa.assignedCompany || "") &&
        !(await ensureAssignableCompany(req, res, assignTo))
      ) {
        return;
      }

      const vendorIds = await resolveCompanyVendorIds(assignTo);
      if (vendorIds.length === 0) {
        return sendError(
          res,
          "This company has no active vendor users to assign",
          400,
        );
      }
      sa.assignmentType = "company";
      sa.assignedCompany = assignTo;
      sa.vendor = null;
      sa.vendorResponses = vendorIds.map((userId) => ({
        user: userId,
        response: "pending",
      }));
      vendorIdsToNotify = vendorIds;
    }

    sa.vendorResponse = "pending";
    sa.declinedDate = null;
    sa.vendorSeenAt = null;
    sa.reassignedAt = new Date();
    sa.reassignedBy = req.user._id;
    sa.awaitingCycleRouting = false;

    await sa.save();
    AuditService.logActivity({ entityType: "service_agreement", entityId: sa._id, action: "assigned", actionDetails: `Service agreement ${sa.serviceAgreementNumber} reassigned to a ${targetType === "vendor" ? "vendor" : "vendor company"}`, changes: [{ field: targetType === "vendor" ? "vendor" : "assignedCompany", oldValue: null, newValue: assignTo }], buildingId: sa.building, performedBy: req.user._id, ipAddress: req.ip, userAgent: req.get("User-Agent") }).catch(() => {});

    await Promise.all(
      vendorIdsToNotify.map((vendorId) =>
        createNotification({
          user: vendorId,
          role: "Vendor",
          type: "SERVICE_AGREEMENT_ASSIGNED",
          title: "Service Agreement Reassigned to You",
          message: `Service agreement ${sa.serviceAgreementNumber} has been reassigned. Please Accept or Decline.`,
          entityType: "ServiceAgreement",
          entityId: sa._id,
        }),
      ),
    );

    const populated = await ServiceAgreement.findById(id)
      .populate("vendor", "companyName technicianName")
      .populate("assignedCompany", "companyName");

    return sendSuccess(res, "Service agreement reassigned successfully", {
      serviceAgreement: populated,
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to reassign service agreement",
      500,
    );
  }
};
