const mongoose = require("mongoose");
const Company = require("../../models/ContactCards/Company");
const VendorType = require("../../models/ContactCards/VendorType");
const User = require("../../models/User");
const Bank = require("../../models/Accounts/Bank");
const { generateAccountNumber } = require("../../utils/generateAccountNumber");
const { encryptField, decryptField } = require("../../utils/fieldEncryption");
const { sendSuccess, sendError } = require("../../utils/response");
const { escapeRegex } = require("../../utils/stringUtils");
const resolveCompanyVendorIds = require("../../utils/resolveCompanyVendorIds");
const {
  buildWorkOrderFilter,
  buildServiceAgreementFilter,
  buildOpenWorkOrderMatch,
} = require("../workOrder/workOrderQueryBuilder");
const WorkOrder = require("../../models/WorkOrder");
const ServiceAgreement = require("../../models/ServiceAgreement");
const AuditService = require("../../services/auditService");
const { validateEpayPayload } = require("../../utils/epayPayload");
const endUserSessions = require("../../utils/endUserSessions");
const {
  reactivateCompanyWithVendors,
} = require("../../utils/companyVendorCascade");
const {
  getContactCardScope,
  findCompanyInScope,
  getCompanyScopeFilter,
} = require("../../utils/contactCardScope");

// Query-string search text; non-strings (e.g. ?search[$ne]=x) count as empty
const searchText = (value) => (typeof value === "string" ? value : "");

// Team scope guard: true when the company is visible to the caller,
// otherwise sends 404 (never reveals out-of-scope companies exist)
const ensureCompanyInScope = async (req, res, id) => {
  const company = await findCompanyInScope(req, id);
  if (!company) {
    sendError(res, "Company not found", 404);
    return false;
  }
  return true;
};

// Create Company
exports.createCompany = async (req, res) => {
  try {
    const {
      companyName,
      vendorType,
      paymentName,
      companyEmail,
      companyPhone,
      contactName,
      contactEmail,
      contactPhone,
      notes,
      isETransferClient,
    } = req.body;

    // Validation
    if (!companyName?.trim()) {
      return sendError(res, "Company name is required", 400);
    }

    if (!vendorType) {
      return sendError(res, "Vendor type is required", 400);
    }

    //  Verify vendor type exists
    const vendorExists = await VendorType.findById(vendorType);
    if (!vendorExists) {
      return sendError(res, "Invalid vendor type", 400);
    }

    //  ATOMIC ACCOUNT NUMBER
    const accountNumber = await generateAccountNumber({
      counterId: "companyAccountNumber",
      startFrom: 100,
      minDigits: 3,
      maxDigits: 4,
    });

    const company = await Company.create({
      companyName: companyName.trim(),
      vendorType,
      paymentName,
      companyEmail,
      companyPhone,
      contactName,
      contactEmail,
      contactPhone,
      notes,
      isETransferClient: Boolean(isETransferClient),
      companyAccountNumber: accountNumber,
      createdBy: req.user?._id,
    });

    return sendSuccess(res, "Company created successfully", { company }, 201);
  } catch (err) {
    if (err.code === 11000) {
      // Name index, alone or as part of a compound index (e.g. team + name)
      const keys = err.keyPattern || err.keyValue || {};
      if (Object.prototype.hasOwnProperty.call(keys, "companyNameNormalized")) {
        return sendError(
          res,
          "A company with this name already exists. Please contact your administrator.",
          400,
        );
      }
      // Another unique index (e.g. account number): field name only, no values
      console.error(
        "createCompany duplicate key on field:",
        Object.keys(keys).join(",") || "unknown",
      );
      return sendError(
        res,
        "Something went wrong while creating the company. Please try again.",
        400,
      );
    }
    return sendError(res, err.message, 500);
  }
};

// List of Companies
exports.listCompanies = async (req, res) => {
  try {
    const { vendorType = "", page = 1, limit = 50 } = req.query;
    const search = searchText(req.query.search);

    // Team scope — null means Admin (no restriction)
    const scope = await getContactCardScope(req.user);

    const query = {
      isActive: true,
      ...(scope?.companyFilter || {}),
    };

    if (search) {
      query.companyName = {
        $regex: escapeRegex(search.trim()),
        $options: "i",
      };
    }

    if (vendorType && mongoose.Types.ObjectId.isValid(vendorType)) {
      query.vendorType = vendorType;
    }

    const companies = await Company.find(query)
      .populate("vendorType", "name")
      .sort({ companyName: 1 })
      .limit(Number(limit))
      .skip((page - 1) * limit)
      .lean();

    return sendSuccess(res, "Companies fetched", { companies });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

// For Filters and Dropdowns
exports.getCompaniesList = async (req, res) => {
  try {
    // Team scope — null means Admin (no restriction)
    const scopeFilter = await getCompanyScopeFilter(req.user);

    const companies = await Company.find({
      isActive: true,
      ...(scopeFilter || {}),
    })
      .select("companyName")
      .sort({ companyName: 1 })
      .lean();

    return sendSuccess(res, "Companies fetched", {
      companies,
    });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

// Get single company details
exports.getCompanyDetails = async (req, res) => {
  try {
    const { id } = req.params;
    const { includeVendors } = req.query;

    if (!(await ensureCompanyInScope(req, res, id))) return;

    //  fetch company
    const company = await Company.findById(id)
      .populate("vendorType", "name")
      .populate("lastUpdatedBy", "preferredName email")
      .lean();

    if (!company) {
      return sendError(res, "Company not found", 404);
    }

    let vendors = [];

    // optionally fetch vendors
    if (includeVendors === "true") {
      vendors = await User.find({
        role: "Vendor",
        company: id,
        isActive: true,
      })
        .select("technicianName email accountNumber createdAt")
        .sort({ createdAt: -1 })
        .lean();
    }

    return sendSuccess(res, "Company fetched", {
      company,
      vendors,
    });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

exports.searchCompanies = async (req, res) => {
  try {
    const { limit = 20 } = req.query;
    const q = searchText(req.query.q);

    // Team scope — null means Admin (no restriction)
    const scopeFilter = await getCompanyScopeFilter(req.user);

    const query = { isActive: true, ...(scopeFilter || {}) };

    if (q.trim()) {
      // Uses the companyNameNormalized index for fast prefix/substring search
      query.companyName = { $regex: escapeRegex(q.trim()), $options: "i" };
    }

    const companies = await Company.find(query)
      .select("companyName companyAccountNumber vendorType")
      .populate("vendorType", "name")
      .sort({ companyName: 1 })
      .limit(Math.min(Number(limit) || 20, 50))
      .lean();

    return sendSuccess(res, "Companies fetched", { companies });
  } catch (err) {
    return sendError(res, err.message || "Failed to search companies", 500);
  }
};

// Get Work Orders by Company
exports.getCompanyWorkOrders = async (req, res) => {
  try {
    const { id } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    if (!(await ensureCompanyInScope(req, res, id))) return;

    // Jobs stay with the company even if that vendor is inactive
    const vendorIds = await resolveCompanyVendorIds(id, {
      includeInactive: true,
    });
    if (vendorIds.length === 0) {
      return sendSuccess(res, "Work orders fetched", {
        workOrders: [],
        pagination: { current: page, pages: 0, total: 0 },
      });
    }

    const filter = await buildWorkOrderFilter(req.query, {
      vendor: { $in: vendorIds },
    });

    const [workOrders, total] = await Promise.all([
      WorkOrder.find(filter)
        .populate("building", "buildingAbbreviation formData.address")
        .populate("vendor", "companyName technicianName")
        .populate("category", "name")
        .populate("dynamicStatus", "name description isDefault")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      WorkOrder.countDocuments(filter),
    ]);

    return sendSuccess(res, "Work orders fetched", {
      workOrders,
      pagination: { current: page, pages: Math.ceil(total / limit), total },
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch company work orders",
      500,
    );
  }
};

// Get Service Agreements by Company
exports.getCompanyServiceAgreements = async (req, res) => {
  try {
    const { id } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    if (!(await ensureCompanyInScope(req, res, id))) return;

    // Jobs stay with the company even if that vendor is inactive
    const vendorIds = await resolveCompanyVendorIds(id, {
      includeInactive: true,
    });
    if (vendorIds.length === 0) {
      return sendSuccess(res, "Service agreements fetched", {
        serviceAgreements: [],
        pagination: { current: page, pages: 0, total: 0 },
      });
    }

    const filter = await buildServiceAgreementFilter(req.query, {
      vendor: { $in: vendorIds },
    });

    const [serviceAgreements, total] = await Promise.all([
      ServiceAgreement.find(filter)
        .populate("building", "buildingAbbreviation formData.address")
        .populate("vendor", "companyName technicianName status")
        .populate("category", "name")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      ServiceAgreement.countDocuments(filter),
    ]);

    return sendSuccess(res, "Service agreements fetched", {
      serviceAgreements,
      pagination: { current: page, pages: Math.ceil(total / limit), total },
    });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to fetch company service agreements",
      500,
    );
  }
};

// Company Details cards: open work orders / service agreements that this
// company's vendors have accepted.
exports.getCompanyOverview = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, "Invalid company id", 400);
    }

    if (!(await ensureCompanyInScope(req, res, id))) return;

    // Accepted jobs stay with the company even if that vendor was removed later
    const [vendorIds, openWorkOrderMatch, vendorCount] = await Promise.all([
      resolveCompanyVendorIds(id, { includeInactive: true }),
      buildOpenWorkOrderMatch(),
      User.countDocuments({ company: id, role: "Vendor", isActive: true }),
    ]);

    if (!vendorIds.length) {
      return sendSuccess(res, "Company overview fetched", {
        vendorCount,
        openWorkOrders: 0,
        openServiceAgreements: 0,
        closedWorkOrders: 0,
        activeServiceAgreements: 0,
      });
    }

    const acceptedByCompanyVendor = {
      vendor: { $in: vendorIds },
      vendorResponse: "accepted",
    };

    const [openWorkOrders, openServiceAgreements, closedWorkOrders] =
      await Promise.all([
        WorkOrder.countDocuments({
          ...openWorkOrderMatch,
          ...acceptedByCompanyVendor,
        }),
        ServiceAgreement.countDocuments({
          ...acceptedByCompanyVendor,
          status: "open",
        }),
        WorkOrder.countDocuments({
          vendor: { $in: vendorIds },
          status: "closed",
        }),
      ]);

    return sendSuccess(res, "Company overview fetched", {
      vendorCount,
      openWorkOrders,
      openServiceAgreements,
      closedWorkOrders,
      // Kept for older callers — same value as openServiceAgreements
      activeServiceAgreements: openServiceAgreements,
    });
  } catch (err) {
    console.error("getCompanyOverview error:", err);
    return sendError(res, "Failed to fetch company overview", 500);
  }
};

// Update Company
exports.updateCompany = async (req, res) => {
  try {
    const { id } = req.params;

    const {
      companyName,
      vendorType,
      paymentName,
      companyEmail,
      companyPhone,
      contactName,
      contactEmail,
      contactPhone,
      notes,
      isETransferClient,
    } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, "Invalid company id", 400);
    }

    if (!(await ensureCompanyInScope(req, res, id))) return;

    if (!companyName?.trim()) {
      return sendError(res, "Company name is required", 400);
    }

    if (!vendorType) {
      return sendError(res, "Vendor type is required", 400);
    }

    // verify vendor type
    const vendorExists = await VendorType.findById(vendorType);
    if (!vendorExists) {
      return sendError(res, "Invalid vendor type", 400);
    }

    const company = await Company.findByIdAndUpdate(
      id,
      {
        companyName: companyName.trim(),
        vendorType,
        paymentName,
        companyEmail,
        companyPhone,
        contactName,
        contactEmail,
        contactPhone,
        notes,
        isETransferClient: Boolean(isETransferClient),
        lastUpdatedBy: req.user?._id,
        lastUpdatedAt: new Date(),
      },
      { new: true },
    ).populate([
      { path: "vendorType", select: "name" },
      { path: "lastUpdatedBy", select: "preferredName email" },
    ]);

    if (!company) {
      return sendError(res, "Company not found", 404);
    }

    return sendSuccess(res, "Company updated successfully", { company });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

// Reactivate a deactivated company
exports.reactivateCompany = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, "Invalid company id", 400);
    }

    if (!(await ensureCompanyInScope(req, res, id))) return;

    const company = await Company.findById(id).select(
      "companyName companyAccountNumber isActive deactivatedAt paymentInfoPurgedAt",
    );

    if (!company) {
      return sendError(res, "Company not found", 404);
    }

    if (company.isActive) {
      return sendError(res, "This company is already active", 400);
    }

    // Banking details erased by the 72-hour retention job cannot be restored
    const paymentInfoWasPurged = Boolean(company.paymentInfoPurgedAt);

    // The vendors this company's deactivation switched off come back with it
    const { company: updated, vendorCount } =
      await reactivateCompanyWithVendors(req, id);
    if (!updated) {
      return sendError(res, "This company is already active", 400);
    }
    await updated.populate([
      { path: "vendorType", select: "name" },
      { path: "lastUpdatedBy", select: "preferredName email" },
    ]);

    await AuditService.logActivity({
      module: "Company",
      action: "REACTIVATE",
      entityId: company._id,
      userId: req.user?._id,
      description:
        `Reactivated company ${company.companyName} (#${company.companyAccountNumber}), ${vendorCount} vendor${vendorCount === 1 ? "" : "s"} activated` +
        (paymentInfoWasPurged
          ? " — banking details had already been erased under the retention policy"
          : ""),
    }).catch(console.error);

    return sendSuccess(res, "Company reactivated successfully", {
      company: updated,
      paymentInfoWasPurged,
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to reactivate company", 500);
  }
};

// Remove Vendor From Company
exports.removeVendorFromCompany = async (req, res) => {
  try {
    const { companyId, vendorId } = req.params;

    if (!(await ensureCompanyInScope(req, res, companyId))) return;

    const vendor = await User.findOneAndUpdate(
      {
        _id: vendorId,
        company: companyId,
        role: "Vendor",
        // Also a vendor this company's deactivation switched off: clearing the
        // marker keeps them off when the company is reactivated
        $or: [{ isActive: true }, { deactivatedVia: companyId }],
      },
      {
        isActive: false,
        deactivatedVia: null,
      },
      { new: true },
    );

    if (!vendor) {
      return sendError(res, "Vendor not found in this company", 404);
    }

    // All devices: tokens, push, live sockets (never throws)
    await endUserSessions([vendor._id]);

    return sendSuccess(res, "Vendor removed successfully");
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

// Get Company Payment Info (E-Pay)
exports.getCompanyPaymentInfo = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, "Invalid company id", 400);
    }

    if (!(await ensureCompanyInScope(req, res, id))) return;

    const company = await Company.findById(id).select("paymentInfo.epay");

    if (!company) {
      return sendError(res, "Company not found", 404);
    }

    const epay = company.paymentInfo?.epay;
    if (!epay || !epay.bankId) {
      return sendSuccess(res, "Payment info fetched", { epay: null });
    }

    return sendSuccess(res, "Payment info fetched", {
      epay: {
        bankInfoMethod: epay.bankInfoMethod,
        bankId: epay.bankId,
        bankName: epay.bankName,
        institutionNumber: epay.institutionNumber,
        transit: epay.transit,
        accountNumberLast4: epay.accountNumberLast4,
        // accountType: epay.accountType,
        billingFirstName: epay.billingFirstName,
        billingLastName: epay.billingLastName,
        billingAddress: epay.billingAddress,
        billingEmail: epay.billingEmail,
      },
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch payment info", 500);
  }
};

// Update Company Payment Info (E-Pay)
exports.updateCompanyPaymentInfo = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, "Invalid company id", 400);
    }

    if (!(await ensureCompanyInScope(req, res, id))) return;

    const { errors, bank } = await validateEpayPayload(req.body);
    if (errors.length) {
      return sendError(res, errors.join(" "), 400);
    }

    const company = await Company.findById(id);
    if (!company) {
      return sendError(res, "Company not found", 404);
    }

    const {
      transit,
      accountNumber,
      // accountType,
      billingFirstName,
      billingLastName,
      billingAddress,
      billingEmail,
      bankInfoMethod,
    } = req.body;

    const last4 = accountNumber.slice(-4);

    company.paymentInfo = company.paymentInfo || {};
    company.paymentInfo.epay = {
      bankInfoMethod: bankInfoMethod || "eft",
      bankId: bank._id,
      bankName: bank.name,
      institutionNumber: bank.institutionNumber,
      transit,
      accountNumberLast4: last4,
      accountNumberEncrypted: encryptField(accountNumber),
      // accountType,
      billingFirstName,
      billingLastName,
      billingAddress,
      billingEmail,
      updatedAt: new Date(),
      updatedBy: req.user?._id,
      source: "internal",
      approvedBy: null, // a direct internal edit needs no approval
      approvedAt: null,
      changeRequest: null,
    };

    await company.save();

    await AuditService.logActivity({
      module: "Company",
      action: "UPDATE_PAYMENT_INFO",
      entityId: company._id,
      userId: req.user?._id,
      description: `Updated E-Pay payment info for company ${company.companyName || company._id} (account ending in ${last4})`,
    });

    return sendSuccess(res, "Payment info updated successfully", {
      epay: {
        bankInfoMethod: company.paymentInfo.epay.bankInfoMethod,
        bankId: company.paymentInfo.epay.bankId,
        bankName: company.paymentInfo.epay.bankName,
        institutionNumber: company.paymentInfo.epay.institutionNumber,
        transit: company.paymentInfo.epay.transit,
        accountNumberLast4: last4,
        // accountType: company.paymentInfo.epay.accountType,
        billingFirstName: company.paymentInfo.epay.billingFirstName,
        billingLastName: company.paymentInfo.epay.billingLastName,
        billingAddress: company.paymentInfo.epay.billingAddress,
        billingEmail: company.paymentInfo.epay.billingEmail,
      },
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to update payment info", 500);
  }
};

// Reveal full account number (only called when user clicks Edit)
exports.revealCompanyAccountNumber = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, "Invalid company id", 400);
    }

    if (!(await ensureCompanyInScope(req, res, id))) return;

    const company = await Company.findById(id).select(
      "companyName +paymentInfo.epay.accountNumberEncrypted paymentInfo.epay.bankId",
    );
    if (!company) {
      return sendError(res, "Company not found", 404);
    }

    const epay = company.paymentInfo?.epay;
    if (!epay || !epay.accountNumberEncrypted) {
      return sendError(res, "No saved account number found", 404);
    }

    const accountNumber = decryptField(epay.accountNumberEncrypted);

    await AuditService.logActivity({
      module: "Company",
      action: "REVEAL_PAYMENT_INFO",
      entityId: company._id,
      userId: req.user?._id,
      description: `Viewed full bank account number for company ${company.companyName || company._id}`,
    });

    return sendSuccess(res, "Account number revealed", { accountNumber });
  } catch (err) {
    return sendError(
      res,
      err.message || "Failed to reveal account number",
      500,
    );
  }
};
