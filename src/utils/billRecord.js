/**
 * Shared by Money Out and the Company Ledger (staff bills):
 *   - buildParentFilter: the caller's invoice scope (parent WO / SA in scope)
 *   - billFileIds / loadBillFiles: a bill's files, one query per page
 *   - toBillRecord: one invoice → the Money Out record (+ additive fields)
 */
const WorkOrder = require("../models/WorkOrder");
const ServiceAgreement = require("../models/ServiceAgreement");
const Document = require("../models/Notes&Documents/Document");
require("../models/ContactCards/Company"); // registers "Company" for COMPANY_POPULATE
const {
  getWorkOrderScope,
  getServiceAgreementScope,
} = require("./repairScope");
const { BROKERAGE_ROLES } = require("../constants/roles");
const { brokerageParentScopes } = require("./invoiceBrokerageScope");

const getAddress = (building) => {
  if (!building) return "—";

  return (
    building.formData?.address ||
    building.formData?.fullAddress ||
    building.buildingAbbreviation ||
    "—"
  );
};

const BUILDING_SELECT =
  "buildingAbbreviation formData.address formData.fullAddress";

// `type` of a Service Agreement row (WO rows keep their workOrderType)
const SERVICE_AGREEMENT_TYPE = "Service Agreement";

// Any invoice with a WO or SA parent (no team filter)
const UNSCOPED_PARENT_FILTER = [
  { workOrder: { $ne: null } },
  { serviceAgreement: { $ne: null } },
];

// Scope fallback that matches no document (every doc has an _id)
const MATCH_NOTHING = { _id: null };

/** $or on invoices whose parent WO / SA matches the given filters */
const parentIdsFilter = async (woFilter, saFilter) => {
  const [woIds, saIds] = await Promise.all([
    WorkOrder.find(woFilter).distinct("_id"),
    ServiceAgreement.find(saFilter).distinct("_id"),
  ]);
  return [
    { workOrder: { $in: woIds } },
    { serviceAgreement: { $in: saIds } },
  ];
};

/**
 * Invoice parent filter ($or) for the caller — the same scope
 * canAccessInvoice applies (parent WO / SA in scope; Admin unscoped).
 */
const buildParentFilter = async (user) => {
  // BrokerageAdmin / BrokerageAccounts / BrokerageUser → their own brokerage
  // only; unresolvable brokerage (null) → nothing
  if (BROKERAGE_ROLES.includes(user.role)) {
    const scopes = await brokerageParentScopes(user);
    return parentIdsFilter(
      scopes?.wo ?? MATCH_NOTHING,
      scopes?.sa ?? MATCH_NOTHING,
    );
  }

  // Only Admin is unscoped (resolveTeamUserIds → null for Admin only)
  if (user.role === "Admin") return UNSCOPED_PARENT_FILTER;

  const [woScope, saScope] = await Promise.all([
    getWorkOrderScope(user),
    getServiceAgreementScope(user),
  ]);

  // A null scope for anyone else must never mean "everything"
  return parentIdsFilter(woScope ?? MATCH_NOTHING, saScope ?? MATCH_NOTHING);
};

/** Document ids of a bill: `documents`, else the single `document` (older) */
const billFileIds = (invoice) => {
  if (Array.isArray(invoice.documents) && invoice.documents.length) {
    return invoice.documents.map(String);
  }
  return invoice.document ? [String(invoice.document)] : [];
};

/** id → Document (name / url / type) for every file of these invoices: one query */
const loadBillFiles = async (invoices) => {
  const ids = [...new Set(invoices.flatMap(billFileIds))];
  if (ids.length === 0) return new Map();
  const docs = await Document.find({ _id: { $in: ids } })
    .select("fileName originalFileName fileUrl mimeType")
    .lean();
  return new Map(docs.map((d) => [String(d._id), d]));
};

/**
 * A bill's files: [{ _id, name, url, mimeType }]. A file whose Document is
 * gone (or a vendor invoice without one) falls back to the invoice's own
 * file, with _id null (it can't be removed through the bill).
 */
const billFiles = (invoice, filesById) => {
  const files = billFileIds(invoice)
    .map((id) => filesById.get(id))
    .filter(Boolean)
    .map((d) => ({
      _id: d._id,
      name: d.originalFileName || d.fileName || null,
      url: d.fileUrl,
      mimeType: d.mimeType ?? null,
    }));
  if (
    invoice.fileUrl &&
    !files.some((f) => f.url === invoice.fileUrl)
  ) {
    files.unshift({
      _id: null,
      name: invoice.originalFileName ?? null,
      url: invoice.fileUrl,
      mimeType: invoice.mimeType ?? null,
    });
  }
  return files;
};

/**
 * Invoice (lean, workOrder / serviceAgreement + building populated) → the
 * Money Out record. Existing fields keep their names, values and order;
 * source / editable / accountId / files / updatedAt are added at the end.
 * Returns null when the parent WO / SA was deleted.
 */
const toBillRecord = (invoice, { categoryMap, filesById }) => {
  const parent = invoice.workOrder || invoice.serviceAgreement || null;
  if (!parent) return null; // parent WO / SA deleted
  const isWorkOrder = Boolean(invoice.workOrder);
  const source = invoice.source === "staff" ? "staff" : "vendor";

  return {
    _id: invoice._id,
    workOrderId: parent._id,
    workOrderNumber:
      (isWorkOrder
        ? parent.workOrderNumber
        : parent.serviceAgreementNumber) || "—",
    type: isWorkOrder
      ? parent.workOrderType || "—"
      : SERVICE_AGREEMENT_TYPE,
    workOrderDescription: parent.description || "—",
    address: getAddress(parent.building),
    category:
      categoryMap.get(String(parent.category)) ||
      parent.category ||
      "—",
    comments: invoice.confirmedData?.comments || "",
    amount: invoice.confirmedData?.amount ?? null,
    currency: invoice.extractedData?.currency || "CAD",
    invoiceNumber: invoice.confirmedData?.invoiceNumber || "—",
    confirmedAt: invoice.confirmedAt,
    // null for a staff bill without a file
    fileUrl: invoice.fileUrl ?? null,
    originalFileName: invoice.originalFileName ?? null,
    mimeType: invoice.mimeType ?? null,
    billNumber: invoice.billNumber || null,
    // ── Added (Edit Bill) ──
    source,
    editable: source === "staff" && invoice.status === "confirmed",
    accountId: invoice.account ?? null,
    files: billFiles(invoice, filesById),
    updatedAt: invoice.updatedAt ?? null,
    // Staff bills: their company (COMPANY_POPULATE); vendor invoices: null
    companyName: invoice.company?.companyName ?? null,
  };
};

// One populate on the list query (no N+1): only the company's name
const COMPANY_POPULATE = { path: "company", select: "companyName" };

// Fields toBillRecord reads (besides the populated parents)
const BILL_RECORD_SELECT = [
  "workOrder",
  "serviceAgreement",
  "confirmedData",
  "confirmedAt",
  "fileUrl",
  "originalFileName",
  "mimeType",
  "billNumber",
  "extractedData.currency",
  "source",
  "status",
  "account",
  "document",
  "documents",
  "updatedAt",
  "company",
].join(" ");

module.exports = {
  getAddress,
  BUILDING_SELECT,
  SERVICE_AGREEMENT_TYPE,
  MATCH_NOTHING,
  buildParentFilter,
  billFileIds,
  billFiles,
  loadBillFiles,
  toBillRecord,
  BILL_RECORD_SELECT,
  COMPANY_POPULATE,
};
