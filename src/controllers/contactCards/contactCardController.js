const mongoose = require("mongoose");

const Company = require("../../models/ContactCards/Company");
const Contact = require("../../models/ContactCards/Contact");
const {
  buildStatusFilter,
  toStatusLabel,
} = require("../../utils/contactCardStatus");
const { sendError, sendSuccess } = require("../../utils/response");
const { escapeRegex } = require("../../utils/stringUtils");
const User = require("../../models/User");
const { createOwnerUser } = require("../../utils/createOwnerUser");
const { getContactCardScope } = require("../../utils/contactCardScope");
const { deactivateCompanies } = require("../../utils/companyVendorCascade");

const normalizeEmail = (e) =>
  String(e || "")
    .trim()
    .toLowerCase();

const CONTACT_FIELDS = [
  "contactType",
  "preferredName",
  "legalName",
  "primaryEmail",
  "alternateEmail",
  "phones",
  "tenantInfo",
  "ownerInfo",
  "teamInfo",
  "subscriberInfo",
  "prospectInfo",
];
const pick = (obj = {}, keys) =>
  Object.fromEntries(
    keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]),
  );

exports.createContact = async (req, res) => {
  try {
    const payload = pick(req.body, CONTACT_FIELDS);

    // Empty "Preferred Method" selection → not set (passes the enum)
    if (
      payload.ownerInfo &&
      typeof payload.ownerInfo === "object" &&
      !String(payload.ownerInfo.preferredCommunication ?? "").trim()
    ) {
      payload.ownerInfo = { ...payload.ownerInfo };
      delete payload.ownerInfo.preferredCommunication;
    }

    if (!payload.preferredName?.trim()) {
      return sendError(res, "Preferred name is required", 400);
    }
    if (!payload.legalName?.trim()) {
      return sendError(res, "Legal name is required", 400);
    }
    if (!payload.primaryEmail?.trim()) {
      return sendError(res, "Primary email is required", 400);
    }
    if (!payload.contactType) {
      return sendError(res, "Contact type is required", 400);
    }

    const emailNorm = normalizeEmail(payload.primaryEmail);
    payload.primaryEmail = emailNorm;
    const isOwner = payload.contactType === "Owner";

    const [existingContact, existingUser] = await Promise.all([
      Contact.findOne({ primaryEmailNormalized: emailNorm, isActive: true })
        .select("preferredName contactType")
        .lean(),

      isOwner
        ? User.findOne({ email: emailNorm }).select("preferredName role").lean()
        : null,
    ]);

    if (existingContact) {
      return sendError(
        res,
        "A contact with this email already exists. Please contact your administrator.",
        409,
      );
    }
    if (existingUser) {
      return sendError(
        res,
        existingUser.role === "Owner"
          ? "An owner with this email already exists. Use Add Owner on the portfolio to attach them."
          : "A user with this email already exists. Please contact your administrator.",
        409,
      );
    }

    const session = await mongoose.startSession();
    let contact;
    try {
      await session.withTransaction(async () => {
        const ownerUser = isOwner
          ? await createOwnerUser(payload, req.user, session)
          : null;

        [contact] = await Contact.create(
          [
            {
              ...payload,
              user: ownerUser?._id || null,
              createdBy: req.user?._id,
            },
          ],
          { session },
        );
      });
    } finally {
      await session.endSession();
    }

    return sendSuccess(res, "Contact created successfully", { contact }, 201);
  } catch (err) {
    if (err.code === 11000) {
      return sendError(
        res,
        "A contact or user with this email already exists.",
        409,
      );
    }
    if (err.name === "ValidationError") {
      return sendError(res, err.message, 400);
    }
    return sendError(res, err.message, 500);
  }
};

exports.getContactsList = async (req, res) => {
  try {
    const {
      contactType,
      status,
      page = 1,
      limit = 10,
      sortBy = "createdAt",
      sortOrder = "desc",
    } = req.query;
    // Non-strings (e.g. ?search[$ne]=x) count as empty; escaped before $regex
    const search = typeof req.query.search === "string" ? req.query.search : "";
    const searchPattern = escapeRegex(search);

    const skip = (page - 1) * limit;

    // Single source of truth: isActive, applied identically to both collections
    const statusFilter = buildStatusFilter(status);

    // Only query what the contactType filter can actually return
    const wantsCompanies =
      !contactType || contactType === "All" || contactType === "Vendor";
    const wantsContacts = contactType !== "Vendor";

    // Team scope — null means Admin (no restriction)
    const scope = await getContactCardScope(req.user);

    /* =============================
       COMPANIES → Vendor cards
    ============================= */
    const companyQuery = { ...statusFilter, ...(scope?.companyFilter || {}) };

    if (search) {
      companyQuery.companyNameNormalized = {
        $regex: searchPattern.toLowerCase(),
        $options: "i",
      };
    }

    /* =============================
       CONTACTS → Individual cards
    ============================= */
    const contactsQuery = { ...statusFilter };

    if (search) {
      contactsQuery.$or = [
        { preferredName: { $regex: searchPattern, $options: "i" } },
        { primaryEmail: { $regex: searchPattern, $options: "i" } },
      ];
    }

    if (contactType && contactType !== "Vendor" && contactType !== "All") {
      contactsQuery.contactType = contactType;
    }

    // contactFilter is an $or too — combine with the search $or via $and
    if (scope) {
      if (contactsQuery.$or) {
        contactsQuery.$and = [{ $or: contactsQuery.$or }, scope.contactFilter];
        delete contactsQuery.$or;
      } else {
        Object.assign(contactsQuery, scope.contactFilter);
      }
    }

    const [companies, contactDocs] = await Promise.all([
      wantsCompanies
        ? Company.find(companyQuery).populate("vendorType", "name").lean()
        : [],
      wantsContacts ? Contact.find(contactsQuery).lean() : [],
    ]);

    const companyCards = companies.map((c) => ({
      _id: c._id,
      name: c.companyName,
      email: c.companyEmail,
      phone: c.companyPhone,
      contactType: "Vendor",
      status: toStatusLabel(c.isActive),
      cardType: "company",
      createdAt: c.createdAt,
    }));

    const individualCards = contactDocs.map((c) => ({
      _id: c._id,
      name: c.preferredName,
      email: c.primaryEmail,
      phone: c.phones?.mobile || "",
      contactType: c.contactType,
      status: toStatusLabel(c.isActive),
      cardType: "individual",
      createdAt: c.createdAt,
    }));

    /* =============================
       MERGE
    ============================= */
    const contacts = [...companyCards, ...individualCards];

    // sort
    contacts.sort((a, b) => {
      const aValue = a[sortBy] || "";
      const bValue = b[sortBy] || "";

      if (typeof aValue === "string") {
        return sortOrder === "asc"
          ? aValue.localeCompare(bValue)
          : bValue.localeCompare(aValue);
      }

      return sortOrder === "asc"
        ? aValue > bValue
          ? 1
          : -1
        : aValue < bValue
          ? 1
          : -1;
    });

    // pagination
    const total = contacts.length;
    const paginated = contacts.slice(skip, skip + Number(limit));

    return sendSuccess(res, "Contacts fetched", {
      contacts: paginated,
      total,
    });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

exports.getContactDetails = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return sendError(res, "Invalid contact id", 400);
    }

    const scope = await getContactCardScope(req.user);

    const contact = await Contact.findOne({
      _id: id,
      ...(scope?.contactFilter || {}),
    })
      .populate("lastUpdatedBy", "preferredName email")
      .lean();

    if (!contact) {
      return sendError(res, "Contact not found", 404);
    }

    /* =============================
       FLATTEN FOR FE (VERY IMPORTANT)
    ============================= */

    const response = {
      _id: contact._id,
      contactType: contact.contactType,
      status: contact.status,
      lastUpdatedBy:
        contact.lastUpdatedBy?.preferredName || contact.lastUpdatedBy?.email,
      lastUpdatedAt: contact.lastUpdatedAt || contact.updatedAt,

      // primary
      preferredName: contact.preferredName,
      legalName: contact.legalName,
      email: contact.primaryEmail,
      alternateEmail: contact.alternateEmail,

      mobile: contact.phones?.mobile,
      home: contact.phones?.home,
      work: contact.phones?.work,
      other: contact.phones?.other,

      /* ===== TENANT ===== */
      ...(contact.tenantInfo && {
        bankName: contact.tenantInfo.bankName,
        homeBranch: contact.tenantInfo.homeBranch,
        hasInsurance: contact.tenantInfo.insurance?.hasInsurance,
        insuranceProvider: contact.tenantInfo.insurance?.provider,
        insurancePolicy: contact.tenantInfo.insurance?.policy,
        tenantNotes: contact.tenantInfo.notes,
      }),

      /* ===== OWNER ===== */
      ...(contact.ownerInfo && {
        preferredCommunication: contact.ownerInfo.preferredCommunication,
        ownerHasInsurance: contact.ownerInfo.insurance?.hasInsurance,
        ownerInsuranceProvider: contact.ownerInfo.insurance?.provider,
        ownerInsurancePolicy: contact.ownerInfo.insurance?.policy,
        ownerNotes: contact.ownerInfo.notes,
      }),

      /* ===== TEAM ===== */
      ...(contact.teamInfo && {
        teamAttachedTo: contact.teamInfo.teamAttachedTo,
        teamType: contact.teamInfo.teamType,
        userRole: contact.teamInfo.userRole,
        permissions: contact.teamInfo.permissions,
      }),
    };

    return sendSuccess(res, "Contact fetched", {
      contact: response,
    });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

// Bulk Delete Contacts
exports.bulkDeleteContacts = async (req, res) => {
  try {
    const { items } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return sendError(res, "No items provided", 400);
    }

    const contactIds = [];
    const companyIds = [];

    // Separate IDs by type
    for (const item of items) {
      if (item.type === "contact") {
        contactIds.push(item.id);
      } else if (item.type === "company") {
        companyIds.push(item.id);
      }
    }

    // Team scope — out-of-scope ids are skipped (null means Admin)
    const scope = await getContactCardScope(req.user);

    // Soft delete (BEST PRACTICE)
    const [contactsResult, companiesResult] = await Promise.all([
      contactIds.length
        ? Contact.updateMany(
            { _id: { $in: contactIds }, ...(scope?.contactFilter || {}) },
            { $set: { isActive: false } },
          )
        : null,

      companyIds.length
        ? // Their vendors are deactivated with them
          deactivateCompanies(req, companyIds, scope?.companyFilter || {})
        : null,
    ]);

    return sendSuccess(res, "Items deleted successfully", {
      contactsDeleted: contactsResult?.modifiedCount || 0,
      companiesDeleted: companiesResult?.modifiedCount || 0,
    });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};
