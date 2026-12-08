const mongoose = require("mongoose");
const Team = require("../../models/Team");
const User = require("../../models/User");
const { sendError, sendSuccess } = require("../../utils/response");
const {
  createInviteToken,
  createUnusablePassword,
} = require("../../utils/inviteToken");
const { sendTeamAdminInviteEmail } = require("../../services/emailService");
const {
  ALL_ROLES,
  INTERNAL_ROLES,
  TEAM_ROLES,
  BROKERAGE_STAFF_ROLES,
} = require("../../constants/roles");
const { generateTeamUniqueId } = require("../../utils/generateTeamUniqueId");
const { validateBankDetails } = require("../../utils/bankDetails");
const bcrypt = require("bcryptjs");
const AuditService = require("../../services/auditService");
const UserStatusLog = require("../../models/UserStatusLog");
const endUserSessions = require("../../utils/endUserSessions");
const {
  withInvitePending,
  isInvitePending,
} = require("../../utils/userInvite");
const {
  actingAdminFilter,
  additionalAdminFilter,
} = require("../../utils/teamAnchor");
const {
  promoteActingAdmin,
  demoteActingAdmin,
  fail,
} = require("../../services/adminDelegationService");
const { INACTIVE_EMAIL_MESSAGE } = require("../../utils/createUserAccount");

// ── Rules ──────────────────────────────────────────────────────────────────
// Franchise = Brokerage, Expansion = Team/Office (client, Oct 26 call).
const TEAM_TYPE_CONFIG = {
  franchise: { adminRole: "BrokerageAdmin", label: "Brokerage" },
  expansion: { adminRole: "OfficeAdmin", label: "Team" },
};
const NOT_READY_TEAM_TYPES = ["subscribe"];

// Form time-zone codes → IANA zone stored on the admin user.
// BC, Alberta and Manitoba are on permanent daylight time since Nov 1, 2026;
// the IANA zones stay the same (the tz database carries the new rules).
const TIME_ZONE_TO_IANA = {
  PCT: "America/Vancouver", // British Columbia
  ABT: "America/Edmonton", // Alberta
  MBT: "America/Winnipeg", // Manitoba
  ET: "America/Toronto", // Ontario – Eastern (EST/EDT)
  CT: "America/Winnipeg", // Ontario – Northwestern (tz data follows Manitoba)
};
const DEFAULT_TIME_ZONE = "ABT";

// Old codes still in some records → new codes
const LEGACY_TIME_ZONE_MAP = { PDT: "PCT", MST: "ABT", CST: "MBT", EDT: "ET" };

const normalizeTimeZone = (code) => {
  const upper = String(code || "").toUpperCase();
  return LEGACY_TIME_ZONE_MAP[upper] || upper;
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE = /^[+()\-\s\d]{7,20}$/;
const POSTAL = /^[A-Za-z0-9\s-]{3,10}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const str = (v, max = 200) =>
  typeof v === "string" ? v.trim().slice(0, max) : "";
const isValidIsoDate = (v) => ISO_DATE.test(v) && !Number.isNaN(Date.parse(v));

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function parseYearEndAudit(input) {
  if (input == null || input === "") return { value: null };
  const month = Number(input.month);
  const day = Number(input.day);
  if (!input.month && !input.day) return { value: null };
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    return { error: "Year-End Audit month is invalid" };
  }
  if (!Number.isInteger(day) || day < 1 || day > DAYS_IN_MONTH[month - 1]) {
    return { error: "Year-End Audit day is invalid for the selected month" };
  }
  return { value: { month, day } };
}

const frontendUrl = () =>
  (process.env.FRONTEND_URL || process.env.CLIENT_URL || "").replace(
    /\/+$/,
    "",
  );

const buildInviteLink = (token) =>
  `${frontendUrl()}/accept-invite?token=${encodeURIComponent(token)}`;

// Never let an email failure turn a committed create into an error
async function trySendInvite({ user, team, token }) {
  try {
    await sendTeamAdminInviteEmail({
      to: user.email,
      name: user.preferredName,
      teamName: team.businessLegalName,
      roleLabel:
        team.teamType === "franchise" ? "Brokerage Admin" : "Team Admin",
      link: buildInviteLink(token),
    });
    return true;
  } catch (err) {
    console.error("Team admin invite email failed:", err);
    return false;
  }
}

// ── Who may create what ───────────────────────────────────────────────────
// Master Admin   → Franchise (brokerage) or Expansion under any brokerage.
// BrokerageAdmin → Expansion ONLY, always under their own brokerage.
//                  teamType / parentBrokerage from the client are ignored.
const findActiveBrokerageOf = (user) =>
  user?.team
    ? Team.findOne({ _id: user.team, teamType: "franchise", status: "Active" })
        .select("businessLegalName companyCity admin")
        .lean()
    : null;

const NOT_LINKED_MESSAGE =
  "Your account is not linked to an active brokerage. Please contact the Master Admin.";

async function resolveCreateScope(user, body) {
  if (user.role === "Admin") return { body };

  if (user.role === "BrokerageAdmin") {
    const brokerage = await findActiveBrokerageOf(user);
    if (!brokerage) return { error: NOT_LINKED_MESSAGE, status: 403 };
    return {
      body: { ...body, teamType: "expansion", parentBrokerage: brokerage._id },
    };
  }

  return { error: "Not allowed to create teams", status: 403 };
}

// Directors: accepts an array or a comma-separated string → clean, unique list
const MAX_DIRECTORS = 20;
function parseDirectors(input) {
  const raw = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(",")
      : [];
  const seen = new Set();
  return raw
    .map((name) => str(name, 120))
    .filter((name) => {
      const key = name.toLowerCase();
      if (!name || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_DIRECTORS);
}

// ── Business + subscription fields
// Only these fields are read from the client. Anything else in the body
// (uniqueIdNumber, status, admin, createdBy, …) is ignored.
function parseBusinessInfo(body, teamType) {
  const errors = [];
  const data = {
    businessLegalName: str(body.businessLegalName, 150),
    registeredTradeName: str(body.registeredTradeName, 150),
    registeredDirectors: parseDirectors(body.registeredDirectors),
    companyPhone: str(body.companyPhone, 20),
    alternatePhone: str(body.alternatePhone, 20),
    companyAddress: str(body.companyAddress, 250),
    companyCity: str(body.companyCity, 120),
    postalCode: str(body.postalCode, 10),
    gstDetails: str(body.gstDetails, 50),
    timeZone: normalizeTimeZone(str(body.timeZone, 5)) || DEFAULT_TIME_ZONE,
    packageType: str(body.packageType, 50),
    anniversaryDate: str(body.anniversaryDate, 10),
  };

  // Franchise only — ignored for expansions
  const yearEndAudit =
    teamType === "franchise"
      ? parseYearEndAudit(body.yearEndAudit)
      : { value: null };
  data.yearEndAudit = yearEndAudit.value;

  if (!data.businessLegalName) errors.push("Business Legal Name is required");
  // Registered Trade Name and Registered Directors are optional
  if (!data.companyPhone) errors.push("Company Phone Number is required");
  else if (!PHONE.test(data.companyPhone))
    errors.push("Company Phone Number is invalid");
  if (!data.gstDetails) errors.push("GST Details are required");
  if (data.alternatePhone && !PHONE.test(data.alternatePhone))
    errors.push("Alternate Phone Number is invalid");
  if (data.postalCode && !POSTAL.test(data.postalCode))
    errors.push("Postal Code is invalid");
  if (!TIME_ZONE_TO_IANA[data.timeZone]) errors.push("Time Zone is invalid");
  if (data.anniversaryDate && !isValidIsoDate(data.anniversaryDate))
    errors.push("Anniversary Date is invalid");
  if (yearEndAudit.error) errors.push(yearEndAudit.error);

  return { errors, data };
}

// One Team Admin block of the form (Name, Email, User Signature Line)
const parseAdminInput = (input) => ({
  name: str(input?.name, 120),
  email: str(input?.email, 254).toLowerCase(),
  signatureLine: str(input?.signatureLine, 500),
});

// ── Additional Team Admins (Create Team / Edit Team) ──────────────────────
// Expansion teams only. Each is an OfficeAdmin with createdBy = teamAdminOf =
// the primary Team Admin (Team.admin), so every team scope (teamAnchor,
// resolveTeamUserIds) gives them the primary's team. Edit Team only adds:
// existing admins are never changed or removed through it.
const MAX_TEAM_ADMINS = 5; // per team, incl. the primary and deactivated ones

// body.additionalAdmins → { errors, admins }. Absent / null / [] → no admins.
// takenEmails: emails already used in this request (the primary's on create).
function parseAdditionalAdmins(input, takenEmails = []) {
  if (input === undefined || input === null) return { errors: [], admins: [] };
  if (!Array.isArray(input)) {
    return { errors: ["Additional Team Admins must be a list"], admins: [] };
  }
  if (input.length > MAX_TEAM_ADMINS - 1) {
    return {
      errors: [`A team can have at most ${MAX_TEAM_ADMINS} Team Admins`],
      admins: [],
    };
  }

  const errors = [];
  const seen = new Set(takenEmails.filter(Boolean));
  const admins = input.map((raw, i) => {
    const label = `Team Admin ${i + 2}`; // the primary is Team Admin 1
    const admin = parseAdminInput(raw && typeof raw === "object" ? raw : {});
    if (!admin.name) errors.push(`${label}: Name is required`);
    if (!EMAIL.test(admin.email)) {
      errors.push(`${label}: Email address is invalid`);
    } else if (seen.has(admin.email)) {
      errors.push(`${label}: Email address is used more than once`);
    }
    seen.add(admin.email);
    if (!admin.signatureLine) errors.push(`${label}: Signature Line is required`);
    return admin;
  });
  return { errors, admins };
}

// One lookup for all new admin emails → { status, message, code? } | null
async function findTakenAdminEmail(admins) {
  if (!admins.length) return null;
  const taken = await User.find({ email: { $in: admins.map((a) => a.email) } })
    .select("email isActive")
    .lean();
  if (!taken.length) return null;
  const inactive = taken.find((u) => u.isActive === false);
  if (inactive) {
    return {
      status: 409,
      message: `${inactive.email}: ${INACTIVE_EMAIL_MESSAGE}`,
      code: "EMAIL_INACTIVE_USER",
    };
  }
  return {
    status: 409,
    message: `A user with this email already exists: ${taken[0].email}`,
  };
}

// New additional Team Admin documents (not saved). Built inside the
// transaction callback, so a retry starts clean.
const buildAdditionalAdmins = ({ admins, team, primaryId, managedBy }) =>
  admins.map((admin) => {
    const invite = createInviteToken();
    const user = new User({
      preferredName: admin.name,
      fullName: admin.name,
      email: admin.email,
      password: createUnusablePassword(),
      role: "OfficeAdmin",
      team: team._id,
      emailSignature: admin.signatureLine,
      timeZone:
        TIME_ZONE_TO_IANA[normalizeTimeZone(team.timeZone)] ||
        TIME_ZONE_TO_IANA[DEFAULT_TIME_ZONE],
      createdBy: primaryId, // team members' anchor: same team data
      teamAdminOf: primaryId, // only ever set here
      ...(managedBy && { managedBy }),
      inviteTokenHash: invite.tokenHash,
      inviteExpires: invite.expiresAt,
    });
    return { user, token: invite.token };
  });

// After commit: one invite email each. A failed email never undoes the save.
const sendAdditionalAdminInvites = (created, team) =>
  Promise.all(
    created.map(async ({ user, token }) => ({
      _id: user._id,
      email: user.email,
      role: user.role,
      inviteEmailSent: await trySendInvite({ user, team, token }),
    })),
  );

const additionalInviteNote = (sent) => {
  const failed = sent.filter((a) => !a.inviteEmailSent).map((a) => a.email);
  return failed.length
    ? `The invitation email could not be sent to ${failed.join(", ")}. Use "Resend invite".`
    : `An invitation email was sent to each new Team Admin.`;
};

// The primary is a real Team Admin: OfficeAdmin, not an Acting or additional
// one (a deactivated account is fine)
const isValidPrimaryTeamAdmin = (adminId, session = null) =>
  adminId
    ? User.findOne({
        _id: adminId,
        role: "OfficeAdmin",
        "adminDelegation.teamAdminId": { $exists: false },
        teamAdminOf: { $exists: false },
      })
        .select("_id")
        .session(session)
        .lean()
    : null;

const adminAddError = (status, message) =>
  Object.assign(new Error(message), { adminAddStatus: status });

function validateCreatePayload(body) {
  const teamType = str(body.teamType, 20).toLowerCase();

  if (NOT_READY_TEAM_TYPES.includes(teamType)) {
    return { errors: ["Subscribe teams are not available yet"] };
  }
  if (!TEAM_TYPE_CONFIG[teamType]) {
    return { errors: ["Team Type must be Franchise or Expansion"] };
  }

  const { errors, data: info } = parseBusinessInfo(body, teamType);
  const data = {
    teamType,
    parentBrokerage: teamType === "expansion" ? body.parentBrokerage : null,
    ...info,
  };

  const admin = parseAdminInput(body.admin);

  if (
    teamType === "expansion" &&
    !mongoose.isValidObjectId(data.parentBrokerage)
  )
    errors.push("Please select the brokerage this team belongs to");

  if (!admin.name) errors.push("Admin User Name is required");
  if (!EMAIL.test(admin.email)) errors.push("Admin email address is invalid");
  if (!admin.signatureLine) errors.push("Admin Signature Line is required");

  return { errors, data, admin };
}

// POST /api/teams  (Master Admin)
// Creates the Brokerage/Team AND its admin user in one transaction, then
// emails the admin a one-time link to set their own password.
exports.createTeam = async (req, res) => {
  const scope = await resolveCreateScope(req.user, req.body || {});
  if (scope.error) return sendError(res, scope.error, scope.status);

  const { errors, data, admin } = validateCreatePayload(scope.body);

  // Optional additional Team Admins (teams only). Absent → same as before.
  const extra = parseAdditionalAdmins(scope.body.additionalAdmins, [
    admin?.email,
  ]);
  errors.push(...extra.errors);
  if (extra.admins.length && data?.teamType === "franchise") {
    errors.push("Additional Team Admins can only be added to teams");
  }

  // Banking is optional, but all-or-nothing once any bank field is filled.
  // Independent lookups run together; responses keep the same order below.
  const [banking, emailTaken] = await Promise.all([
    validateBankDetails(scope.body.banking, { optional: true }),
    User.findOne({ email: admin.email }).select("isActive").lean(),
  ]);
  errors.push(...banking.errors);
  if (errors.length) return sendError(res, errors.join(", "), 400);

  if (emailTaken && emailTaken.isActive === false) {
    return sendError(res, INACTIVE_EMAIL_MESSAGE, 409, {
      code: "EMAIL_INACTIVE_USER",
    });
  }
  if (emailTaken) {
    return sendError(res, "A user with this email already exists", 409);
  }
  const extraTaken = await findTakenAdminEmail(extra.admins);
  if (extraTaken) {
    return sendError(
      res,
      extraTaken.message,
      extraTaken.status,
      extraTaken.code && { code: extraTaken.code },
    );
  }

  const { adminRole } = TEAM_TYPE_CONFIG[data.teamType];
  const invite = createInviteToken();
  const session = await mongoose.startSession();

  let team;
  let user;
  let created = []; // additional Team Admins + their invite tokens
  try {
    await session.withTransaction(async () => {
      // Unique ID is allocated inside the transaction: it is only "used"
      // if the team + admin are really saved (rolled back otherwise).
      const uniqueIdNumber = await generateTeamUniqueId({ session });

      // Built inside the callback so a transient-error retry starts clean
      team = new Team({
        ...data,
        uniqueIdNumber,
        banking: banking.value
          ? { ...banking.value, updatedAt: new Date(), updatedBy: req.user._id }
          : null,
        anniversaryDate: data.anniversaryDate || null,

        createdBy: req.user._id,
      });
      user = new User({
        preferredName: admin.name,
        fullName: admin.name,
        email: admin.email,
        password: createUnusablePassword(),
        role: adminRole,
        team: team._id,
        emailSignature: admin.signatureLine,
        timeZone: TIME_ZONE_TO_IANA[data.timeZone],
        createdBy: req.user._id,
        inviteTokenHash: invite.tokenHash,
        inviteExpires: invite.expiresAt,
      });
      team.admin = user._id;

      // A Team Admin is managed by their brokerage's admin, so they show up
      // in the Brokerage Admin's existing lists (same as createOfficeAdmin).
      if (data.teamType === "expansion") {
        const parent = await Team.findById(data.parentBrokerage)
          .select("admin")
          .session(session)
          .lean();
        if (parent?.admin) user.managedBy = parent.admin;
      }

      // Same team data as the primary (all saved, or none)
      created = buildAdditionalAdmins({
        admins: extra.admins,
        team,
        primaryId: user._id,
        managedBy: user.managedBy,
      });

      await team.save({ session });
      await user.save({ session });
      for (const c of created) await c.user.save({ session });
    });
  } catch (err) {
    if (err?.code === 11000) {
      const field = Object.keys(err.keyPattern || {})[0];
      const message =
        field === "email"
          ? "A user with this email already exists"
          : field === "uniqueIdNumber"
            ? "Could not assign a Unique ID Number. Please try again."
            : "Duplicate value";
      return sendError(res, message, 409);
    }
    if (err?.code === "TEAM_ID_EXHAUSTED") {
      console.error("createTeam failed:", err);
      return sendError(res, err.message, 500);
    }

    if (err?.name === "ValidationError" || /brokerage/i.test(err?.message)) {
      return sendError(res, err.message, 400);
    }
    console.error("createTeam failed:", err);
    return sendError(res, "Failed to create team", 500);
  } finally {
    await session.endSession();
  }

  const inviteEmailSent = await trySendInvite({
    user,
    team,
    token: invite.token,
  });
  const additionalAdmins = await sendAdditionalAdminInvites(created, team);

  const message = inviteEmailSent
    ? `${TEAM_TYPE_CONFIG[team.teamType].label} created. An invitation email was sent to ${user.email}.`
    : `${TEAM_TYPE_CONFIG[team.teamType].label} created, but the invitation email could not be sent. Use "Resend invite".`;

  return sendSuccess(
    res,
    additionalAdmins.length
      ? `${message} ${additionalInviteNote(additionalAdmins)}`
      : message,
    {
      team: {
        _id: team._id,
        teamType: team.teamType,
        businessLegalName: team.businessLegalName,
        uniqueIdNumber: team.uniqueIdNumber,
        parentBrokerage: team.parentBrokerage,
      },
      admin: { _id: user._id, email: user.email, role: user.role },
      inviteEmailSent,
      // Additive: only when additional Team Admins were created
      ...(additionalAdmins.length && { additionalAdmins }),
    },
  );
};

exports.getBrokerages = async (req, res) => {
  try {
    const includeInactive =
      req.query.includeInactive === "true" && req.user?.role === "Admin";
    const filter = {
      teamType: "franchise",
      ...(includeInactive ? {} : { status: "Active" }),
    };
    const brokerages = await Team.find(filter)
      .select("businessLegalName uniqueIdNumber companyCity status")
      .sort({ businessLegalName: 1 })
      .lean();
    return sendSuccess(res, "Brokerages fetched", { brokerages });
  } catch (err) {
    return sendError(res, "Failed to fetch brokerages", 500);
  }
};

exports.resendTeamAdminInvite = async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id))
    return sendError(res, "Invalid team id", 400);

  try {
    const team = await Team.findById(id).select(
      "teamType businessLegalName admin parentBrokerage",
    );
    if (!team) return sendError(res, "Team not found", 404);

    if (req.user.role === "BrokerageAdmin") {
      const ownsTeam =
        req.user.team &&
        team.parentBrokerage &&
        String(team.parentBrokerage) === String(req.user.team);
      // 404 (not 403) so other brokerages' team ids aren't confirmed
      if (!ownsTeam) return sendError(res, "Team not found", 404);
    }

    // Optional userId: an additional Team Admin of this team (absent → the
    // primary Team Admin, as before)
    const { userId } = req.body || {};
    if (
      userId !== undefined &&
      (typeof userId !== "string" || !mongoose.isValidObjectId(userId))
    ) {
      return sendError(res, "Invalid user id", 400);
    }
    const user =
      userId === undefined || String(userId) === String(team.admin)
        ? await User.findById(team.admin)
        : team.teamType === "expansion"
          ? await User.findOne({
              _id: userId,
              ...additionalAdminFilter(),
              team: team._id,
            })
          : null;
    if (!user) return sendError(res, "Team admin not found", 404);
    if (user.inviteAcceptedAt) {
      return sendError(res, "This admin has already set their password", 400);
    }

    const invite = createInviteToken();
    user.inviteTokenHash = invite.tokenHash;
    user.inviteExpires = invite.expiresAt;
    await user.save();

    const sent = await trySendInvite({ user, team, token: invite.token });
    if (!sent)
      return sendError(res, "Could not send the invitation email", 502);
    return sendSuccess(res, `Invitation re-sent to ${user.email}`);
  } catch (err) {
    return sendError(res, "Failed to resend invitation", 500);
  }
};

exports.getMyBrokerage = async (req, res) => {
  try {
    const brokerage = await findActiveBrokerageOf(req.user);
    if (!brokerage) return sendError(res, NOT_LINKED_MESSAGE, 404);
    return sendSuccess(res, "Brokerage fetched", {
      brokerage: {
        _id: brokerage._id,
        businessLegalName: brokerage.businessLegalName,
        companyCity: brokerage.companyCity || "",
      },
    });
  } catch (err) {
    return sendError(res, "Failed to fetch brokerage", 500);
  }
};

// ── Office Locations (Master Admin) ───────────────────────────────────────
const OFFICE_MEMBER_ROLES = [
  ...new Set([...TEAM_ROLES, "InternalTeam", "InspectionClerk"]),
];

// Brokerage-level staff (BrokerageAccounts / BrokerageUser) — they belong to
// the brokerage itself, not to one of its teams. Matched by `team`, with a
// fallback for older accounts that only have createdBy = the Brokerage Admin.
function loadBrokerageStaff(brokerage) {
  const scopes = [{ team: brokerage._id }];
  if (brokerage.admin?._id) {
    scopes.push({
      createdBy: brokerage.admin._id,
      $or: [{ team: null }, { team: { $exists: false } }],
    });
  }
  return User.find({ role: { $in: BROKERAGE_STAFF_ROLES }, $or: scopes })
    .select(
      "preferredName email role isActive createdAt inviteAcceptedAt +inviteTokenHash",
    )
    .sort({ preferredName: 1 })
    .lean()
    .then((rows) => rows.map((row) => withInvitePending(row)));
}

// Member row: invite fields never sent; invitePending only when true, so
// existing rows stay byte-identical
const toMemberRow = ({ inviteTokenHash, inviteAcceptedAt, ...row }) =>
  isInvitePending({ inviteTokenHash, inviteAcceptedAt })
    ? { ...row, invitePending: true }
    : row;

// Acting Admin under its team: role it returns to + since when (no ids)
const toActingAdminRow = ({ adminDelegation: d, ...row }) => ({
  ...row,
  adminDelegation: { previousRole: d.previousRole, grantedAt: d.grantedAt },
});

async function loadBrokerageStructure(brokerageId) {
  const brokerage = await Team.findOne({
    _id: brokerageId,
    teamType: "franchise",
  })
    .select("businessLegalName companyCity status admin")
    .populate("admin", "preferredName email isActive role isLPM")
    .lean();
  if (!brokerage) return null;

  const expansionFilter = {
    teamType: "expansion",
    parentBrokerage: brokerage._id,
  };
  const [expansions, staff, storedAdmins] = await Promise.all([
    Team.find(expansionFilter)
      .select("businessLegalName companyCity status admin createdAt")
      .populate(
        "admin",
        "preferredName email isActive role isLPM inviteAcceptedAt +inviteTokenHash",
      )
      .sort({ businessLegalName: 1 })
      .lean(),
    loadBrokerageStaff(brokerage),
    // Stored Team.admin ids (not the populated docs): an Acting Admin still
    // shows when the original Team Admin account was deleted
    Team.find(expansionFilter).select("admin").lean(),
  ]);

  const teamIds = expansions.map((t) => t._id);
  const adminIds = expansions.map((t) => t.admin?._id).filter(Boolean);
  const storedAdminIds = storedAdmins.map((t) => t.admin).filter(Boolean);

  const [members, actingAdmins, coAdmins] = await Promise.all([
    User.find({
      role: { $in: OFFICE_MEMBER_ROLES },
      $or: [
        { team: { $in: teamIds } },
        {
          createdBy: { $in: adminIds },
          $or: [{ team: null }, { team: { $exists: false } }],
        },
      ],
    })
      .select(
        "preferredName email role isActive isLPM createdBy inviteAcceptedAt +inviteTokenHash",
      )
      .sort({ preferredName: 1 })
      .lean()
      .then((rows) => rows.map(toMemberRow)),
    storedAdminIds.length
      ? User.find(actingAdminFilter({ $in: storedAdminIds }))
          .select("preferredName email role isActive isLPM adminDelegation")
          .lean()
      : [],
    // Additional Team Admins, by their own `team`
    teamIds.length
      ? User.find({ ...additionalAdminFilter(), team: { $in: teamIds } })
          .select(
            "preferredName email isActive role isLPM team inviteAcceptedAt +inviteTokenHash",
          )
          .sort({ createdAt: 1 })
          .lean()
      : [],
  ]);

  const coAdminsByTeam = new Map();
  coAdmins.forEach(({ team, ...u }) => {
    const k = String(team);
    coAdminsByTeam.set(k, [...(coAdminsByTeam.get(k) || []), withInvitePending(u)]);
  });

  const actingByTeam = new Map();
  storedAdmins.forEach((t) => {
    const acting = t.admin
      ? actingAdmins.find(
          (u) => String(u.adminDelegation.teamAdminId) === String(t.admin),
        )
      : null;
    if (acting) actingByTeam.set(String(t._id), toActingAdminRow(acting));
  });

  const teamIdByAdmin = new Map(
    expansions
      .filter((t) => t.admin?._id)
      .map((t) => [String(t.admin._id), String(t._id)]),
  );
  const membersByTeam = new Map(teamIds.map((tid) => [String(tid), []]));
  members.forEach((m) => {
    const key = m.team
      ? String(m.team)
      : teamIdByAdmin.get(String(m.createdBy));
    if (key && membersByTeam.has(key)) membersByTeam.get(key).push(m);
  });

  return {
    brokerage,
    staff,
    expansions: expansions.map((t) => ({
      ...t,
      // invitePending added; the invite fields themselves are not sent
      admin: t.admin ? withInvitePending(t.admin) : t.admin,
      members: membersByTeam.get(String(t._id)) || [],
      // Additive: only on teams that have an Acting Admin
      ...(actingByTeam.has(String(t._id)) && {
        actingAdmin: actingByTeam.get(String(t._id)),
      }),
      // Additive: only on teams with additional Team Admins (same row shape
      // as `admin`, incl. invitePending)
      ...(coAdminsByTeam.has(String(t._id)) && {
        coAdmins: coAdminsByTeam.get(String(t._id)),
      }),
    })),
  };
}

exports.getBrokerageStructure = async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    return sendError(res, "Invalid brokerage id", 400);
  }

  try {
    const structure = await loadBrokerageStructure(id);
    if (!structure) return sendError(res, "Brokerage not found", 404);
    return sendSuccess(res, "Brokerage structure fetched", {
      ...structure,
      canManageAdminAccess: !req.isImpersonated,
    });
  } catch (err) {
    console.error("getBrokerageStructure failed:", err);
    return sendError(res, "Failed to load brokerage teams", 500);
  }
};

exports.getMyBrokerageStructure = async (req, res) => {
  try {
    const brokerage = await findActiveBrokerageOf(req.user);
    if (!brokerage) return sendError(res, NOT_LINKED_MESSAGE, 404);

    const structure = await loadBrokerageStructure(brokerage._id);
    if (!structure) return sendError(res, NOT_LINKED_MESSAGE, 404);
    return sendSuccess(res, "Brokerage structure fetched", {
      ...structure,
      canManageAdminAccess: !req.isImpersonated,
    });
  } catch (err) {
    console.error("getMyBrokerageStructure failed:", err);
    return sendError(res, "Failed to load your teams", 500);
  }
};

// ── Acting Team Admin from Office Locations / Team Management ─────────────
// Master Admin → any team; Brokerage Admin → teams under its own brokerage
// (editScopeFilter, otherwise 404). The rules themselves live in
// services/adminDelegationService (shared with My Team).
// teamAdminId = the team's original Team Admin, never the performer.
const ACTING_ADMIN_ROW_FIELDS =
  "preferredName email role isActive isLPM adminDelegation";

const TEAM_NOT_FOUND = "Team not found";

const checkTeamId = async (req) =>
  mongoose.isValidObjectId(req.params.id)
    ? null
    : { status: 400, message: "Invalid team id" };

async function findScopedTeam(req) {
  const scope = await editScopeFilter(req.user, req.params.id);
  if (!scope) return null;
  return Team.findOne({ ...scope, teamType: "expansion" })
    .select("admin status")
    .lean();
}

// Body userId must be a string id — never an object (no operator injection)
const bodyUserId = (req) =>
  typeof req.body?.userId === "string" ? req.body.userId : "";

const sendDelegationError = (res, e) =>
  sendError(res, e.message, e.status, e.code && { code: e.code });

// POST /api/teams/:id/acting-admin  { userId, password }
exports.promoteTeamActingAdmin = async (req, res) => {
  try {
    const result = await promoteActingAdmin({
      req,
      targetId: bodyUserId(req),
      actorCheck: checkTeamId,
      fields: ACTING_ADMIN_ROW_FIELDS,
      alreadyHasMessage:
        "This team already has an Acting Admin. Remove them first.",
      resolveTeamAdminId: async () => {
        const team = await findScopedTeam(req);
        if (!team) return fail(404, TEAM_NOT_FOUND);
        if (team.status !== "Active") {
          return fail(409, "This team is deactivated");
        }
        // Must be an original Team Admin (a deactivated account is fine)
        const hasTeamAdmin =
          team.admin &&
          (await User.exists({
            _id: team.admin,
            role: "OfficeAdmin",
            "adminDelegation.teamAdminId": { $exists: false },
          }));
        if (!hasTeamAdmin) return fail(409, "This team has no Team Admin");
        return { teamAdminId: team.admin };
      },
    });
    if (result.error) return sendDelegationError(res, result.error);

    return sendSuccess(res, "Team member is now the Acting Admin", {
      actingAdmin: toActingAdminRow(result.user.toObject()),
    });
  } catch (err) {
    console.error("promoteTeamActingAdmin error:", err?.name);
    return sendError(res, "Failed to promote team member", 500);
  }
};

// POST /api/teams/:id/acting-admin/remove  { userId, password }
// Works whoever granted it, and even if Team.admin was deleted / deactivated:
// only the scoped team and a matching Acting Admin are required.
exports.removeTeamActingAdmin = async (req, res) => {
  try {
    const result = await demoteActingAdmin({
      req,
      targetId: bodyUserId(req),
      actorCheck: checkTeamId,
      fields: ACTING_ADMIN_ROW_FIELDS,
      resolveTeamAdminId: async () => {
        const team = await findScopedTeam(req);
        if (!team) return fail(404, TEAM_NOT_FOUND);
        return { teamAdminId: team.admin || null };
      },
    });
    if (result.error) return sendDelegationError(res, result.error);

    return sendSuccess(res, "Acting Admin access removed", {
      actingAdmin: null,
    });
  } catch (err) {
    console.error("removeTeamActingAdmin error:", err?.name);
    return sendError(res, "Failed to remove Acting Admin", 500);
  }
};

// ── Edit Brokerage / Team ─────────────────────────────────────────────────
// Master Admin   → any brokerage or team.
// BrokerageAdmin → only the teams under their own (active) brokerage.
// Locked after create: teamType, parentBrokerage, uniqueIdNumber and the
// admin user (changing those affects roles/hierarchy — separate flows).
const EDIT_NOT_FOUND = "Brokerage or team not found";

// Explicit banking sub-paths: the encrypted account number is never read here
const EDIT_SELECT = [
  "teamType",
  "parentBrokerage",
  "businessLegalName",
  "uniqueIdNumber",
  "registeredTradeName",
  "registeredDirectors",
  "companyPhone",
  "alternatePhone",
  "companyAddress",
  "companyCity",
  "postalCode",
  "gstDetails",
  "timeZone",
  "packageType",
  "anniversaryDate",
  "yearEndAudit",
  "banking.bankId",
  "banking.bankName",
  "banking.institutionNumber",
  "banking.transit",
  "banking.accountNumberLast4",
  "banking.billingFirstName",
  "banking.billingLastName",
  "banking.billingAddress",
  "banking.billingEmail",
  "admin",
  "status",
  "updatedAt",
].join(" ");

// Returns the Mongo filter this user may edit, or null.
// Out-of-scope ids get the same 404 as missing ones (no information leak).
async function editScopeFilter(user, id) {
  if (!mongoose.isValidObjectId(id)) return null;
  if (user.role === "Admin") return { _id: id };

  if (user.role === "BrokerageAdmin") {
    const brokerage = await findActiveBrokerageOf(user);
    if (!brokerage) return null;
    return { _id: id, teamType: "expansion", parentBrokerage: brokerage._id };
  }
  return null;
}

const isoDay = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");

// Whitelisted shape sent to the edit form — never spread the raw document
function toEditDTO(team) {
  const b = team.banking;
  const parent = team.parentBrokerage;
  const admin = team.admin;
  return {
    _id: team._id,
    teamType: team.teamType,
    label: TEAM_TYPE_CONFIG[team.teamType]?.label || "Team",
    parentBrokerage: parent?._id
      ? { _id: parent._id, businessLegalName: parent.businessLegalName }
      : null,
    businessLegalName: team.businessLegalName || "",
    uniqueIdNumber: team.uniqueIdNumber || "",
    registeredTradeName: team.registeredTradeName || "",
    registeredDirectors: team.registeredDirectors || [],
    companyPhone: team.companyPhone || "",
    alternatePhone: team.alternatePhone || "",
    companyAddress: team.companyAddress || "",
    companyCity: team.companyCity || "",
    postalCode: team.postalCode || "",
    gstDetails: team.gstDetails || "",
    timeZone: normalizeTimeZone(team.timeZone) || DEFAULT_TIME_ZONE,
    packageType: team.packageType || "",
    anniversaryDate: isoDay(team.anniversaryDate),
    yearEndAudit: team.yearEndAudit
      ? { month: team.yearEndAudit.month, day: team.yearEndAudit.day }
      : null,
    banking: b?.bankId
      ? {
          bankId: b.bankId,
          bankName: b.bankName || "",
          institutionNumber: b.institutionNumber || "",
          transit: b.transit || "",
          accountNumberLast4: b.accountNumberLast4 || "",
          billingFirstName: b.billingFirstName || "",
          billingLastName: b.billingLastName || "",
          billingAddress: b.billingAddress || "",
          billingEmail: b.billingEmail || "",
        }
      : null,
    admin: admin?._id
      ? {
          _id: admin._id,
          preferredName: admin.preferredName || "",
          email: admin.email || "",
          emailSignature: admin.emailSignature || "",
          inviteAccepted: Boolean(admin.inviteAcceptedAt),
        }
      : null,
    status: team.status,
    updatedAt: team.updatedAt,
  };
}

async function loadTeamForEdit(filter) {
  const team = await Team.findOne(filter)
    .select(EDIT_SELECT)
    .populate("parentBrokerage", "businessLegalName")
    .populate("admin", "preferredName email emailSignature inviteAcceptedAt")
    .lean();
  if (!team) return null;

  const dto = toEditDTO(team);
  if (team.teamType !== "expansion") return dto;
  // Additive: the team's additional Team Admins (read-only), only when any
  const extra = await User.find({ ...additionalAdminFilter(), team: team._id })
    .select("preferredName email emailSignature isActive inviteAcceptedAt")
    .sort({ createdAt: 1 })
    .lean();
  return extra.length
    ? {
        ...dto,
        additionalAdmins: extra.map((u) => ({
          _id: u._id,
          preferredName: u.preferredName || "",
          email: u.email || "",
          emailSignature: u.emailSignature || "",
          isActive: u.isActive !== false,
          inviteAccepted: Boolean(u.inviteAcceptedAt),
        })),
      }
    : dto;
}

// Banking on edit:
//   null                         → every bank field was cleared → remove banking
//   new account number entered   → full validation, replace (same as create)
//   bank changed, no account     → error (account rules depend on the bank)
//   same bank, no account number → keep the stored encrypted account,
//                                  update transit + billing only
async function resolveBankingUpdate(input, team) {
  if (input == null) return { mode: "clear", errors: [] };

  const stored = team.banking;
  const sameBank =
    stored?.bankId && String(stored.bankId) === String(input.bankId || "");
  const newAccount = str(input.accountNumber, 30);

  if (newAccount || !sameBank) {
    const result = await validateBankDetails(input, { optional: true });
    return { mode: "replace", errors: result.errors, value: result.value };
  }

  const errors = [];
  const value = {
    transit: str(input.transit, 5),
    billingFirstName: str(input.billingFirstName, 80),
    billingLastName: str(input.billingLastName, 80),
    billingAddress: str(input.billingAddress, 250),
    billingEmail: str(input.billingEmail, 254).toLowerCase(),
  };
  if (!/^\d{5}$/.test(value.transit))
    errors.push("Transit number must be exactly 5 digits");
  if (!value.billingFirstName) errors.push("Billing first name is required");
  if (!value.billingLastName) errors.push("Billing last name is required");
  if (value.billingEmail && !EMAIL.test(value.billingEmail))
    errors.push("Billing email is invalid");
  return { mode: "keep-account", errors, value };
}

function applyBankingUpdate(team, banking, userId) {
  if (banking.mode === "clear") {
    if (team.banking) team.banking = null;
    return;
  }
  if (banking.mode === "replace") {
    team.banking = {
      ...banking.value,
      updatedAt: new Date(),
      updatedBy: userId,
    };
    return;
  }
  // keep-account: set only these paths, so the encrypted account is untouched
  Object.entries(banking.value).forEach(([key, val]) =>
    team.set(`banking.${key}`, val),
  );
  if (team.isModified("banking")) {
    team.set("banking.updatedAt", new Date());
    team.set("banking.updatedBy", userId);
  }
}

// GET /api/teams/:id  (Master Admin, Brokerage Admin) — prefill the edit form
exports.getTeamForEdit = async (req, res) => {
  try {
    const filter = await editScopeFilter(req.user, req.params.id);
    const team = filter && (await loadTeamForEdit(filter));
    if (!team) return sendError(res, EDIT_NOT_FOUND, 404);
    return sendSuccess(res, `${team.label} details fetched`, { team });
  } catch (err) {
    console.error("getTeamForEdit failed:", err);
    return sendError(res, "Failed to load details", 500);
  }
};

// Edit Team with new Team Admins: the business changes and the new admins
// are saved in ONE transaction (all or nothing), then each gets an invite.
// The 5-admin limit holds under concurrent requests: the count is followed by
// a compare-and-swap on Team.adminsVersion, so a parallel add either makes
// this one retry (MongoDB write conflict → withTransaction re-runs it) or fail
// with 409.
async function saveTeamWithNewAdmins(res, { team, label, admins }) {
  const primaryId = team.admin;

  // Cheap checks before the transaction (repeated inside it)
  if (team.status !== "Active") {
    return sendError(res, "This team is deactivated", 409);
  }
  if (!(await isValidPrimaryTeamAdmin(primaryId))) {
    return sendError(res, "This team has no Team Admin", 409);
  }
  const taken = await findTakenAdminEmail(admins);
  if (taken) {
    return sendError(res, taken.message, taken.status, taken.code && { code: taken.code });
  }

  const parent = await Team.findById(team.parentBrokerage).select("admin").lean();
  const session = await mongoose.startSession();
  let created = [];
  try {
    await session.withTransaction(async () => {
      const fresh = await Team.findOne({ _id: team._id })
        .select("status admin +adminsVersion")
        .session(session)
        .lean();
      if (fresh?.status !== "Active") {
        throw adminAddError(409, "This team is deactivated");
      }
      if (
        String(fresh.admin) !== String(primaryId) ||
        !(await isValidPrimaryTeamAdmin(primaryId, session))
      ) {
        throw adminAddError(409, "This team has no Team Admin");
      }

      // Primary + existing additional admins (deactivated ones count too)
      const existing = await User.countDocuments(
        { teamAdminOf: primaryId },
        { session },
      );
      if (1 + existing + admins.length > MAX_TEAM_ADMINS) {
        throw adminAddError(
          409,
          `A team can have at most ${MAX_TEAM_ADMINS} Team Admins, including deactivated ones. This team has ${1 + existing}.`,
        );
      }

      const locked = await Team.findOneAndUpdate(
        {
          _id: team._id,
          status: "Active",
          admin: primaryId,
          adminsVersion: fresh.adminsVersion ?? null,
        },
        { $inc: { adminsVersion: 1 } },
        { session, timestamps: false, new: true },
      )
        .select("_id")
        .lean();
      if (!locked) {
        throw adminAddError(
          409,
          "The Team Admins of this team were changed by someone else. Reload the page and try again.",
        );
      }

      created = buildAdditionalAdmins({
        admins,
        team,
        primaryId,
        managedBy: parent?.admin,
      });
      if (team.isModified()) await team.save({ session });
      for (const c of created) await c.user.save({ session });
    });
  } catch (err) {
    if (err?.adminAddStatus) return sendError(res, err.message, err.adminAddStatus);
    if (err?.code === 11000) {
      const field = Object.keys(err.keyPattern || {})[0];
      return sendError(
        res,
        field === "email" ? "A user with this email already exists" : "Duplicate value",
        409,
      );
    }
    throw err;
  } finally {
    await session.endSession();
  }

  const additionalAdmins = await sendAdditionalAdminInvites(created, team);
  const updated = await loadTeamForEdit({ _id: team._id });
  return sendSuccess(
    res,
    `${label} updated. ${additionalInviteNote(additionalAdmins)}`,
    { team: updated, additionalAdmins },
  );
}

// PATCH /api/teams/:id  (Master Admin, Brokerage Admin)
exports.updateTeam = async (req, res) => {
  try {
    const filter = await editScopeFilter(req.user, req.params.id);
    const team = filter && (await Team.findOne(filter));
    if (!team) return sendError(res, EDIT_NOT_FOUND, 404);

    const label = TEAM_TYPE_CONFIG[team.teamType]?.label || "Team";
    const body = req.body || {};

    // Optimistic concurrency: don't overwrite a newer save by someone else
    if (
      body.updatedAt &&
      team.updatedAt &&
      new Date(body.updatedAt).getTime() !== team.updatedAt.getTime()
    ) {
      return sendError(
        res,
        `This ${label.toLowerCase()} was changed by someone else. Reload the page to see the latest details.`,
        409,
      );
    }

    // teamType never comes from the client on edit
    const { errors, data } = parseBusinessInfo(body, team.teamType);
    const banking = await resolveBankingUpdate(body.banking, team);
    errors.push(...banking.errors);

    // Optional: add Team Admins (teams only). Absent / [] → same as before.
    const extra = parseAdditionalAdmins(body.additionalAdmins);
    errors.push(...extra.errors);
    if (extra.admins.length && team.teamType !== "expansion") {
      errors.push("Additional Team Admins can only be added to teams");
    }
    if (errors.length) return sendError(res, errors.join(", "), 400);

    team.set({ ...data, anniversaryDate: data.anniversaryDate || null });
    applyBankingUpdate(team, banking, req.user._id);

    if (extra.admins.length) {
      return await saveTeamWithNewAdmins(res, { team, label, admins: extra.admins });
    }

    const changed = team.isModified();
    if (changed) await team.save();
    // Audit: call the same audit-log helper used in utils/lpm.js here
    // (action "TEAM_UPDATED", entity team._id, performer req.user._id).

    const updated = await loadTeamForEdit({ _id: team._id });
    return sendSuccess(
      res,
      changed ? `${label} updated` : "No changes to save",
      { team: updated },
    );
  } catch (err) {
    if (err?.name === "ValidationError") {
      return sendError(res, err.message, 400);
    }
    console.error("updateTeam failed:", err);
    return sendError(res, "Failed to update details", 500);
  }
};

// ── Activate / Deactivate Brokerage or Team ───────────────────────────────
// Master Admin   → any brokerage or team.
// BrokerageAdmin → only teams under their own brokerage
const NO_TEAM = [{ team: null }, { team: { $exists: false } }];

// Never switched off with a team / brokerage: Master Admins and external
// accounts (Owner, Vendor, Tenant)
const CASCADE_EXCLUDED_ROLES = [
  "Admin",
  ...ALL_ROLES.filter((role) => !INTERNAL_ROLES.includes(role)),
];

// Same check as deactivating a user: the performer re-enters their password
async function verifyPerformerPassword(userId, password) {
  if (typeof password !== "string" || !password) return false;
  const me = await User.findById(userId).select("+password");
  if (!me?.password) return false;
  return bcrypt.compare(password, me.password);
}

// Every user who belongs to these teams: the team admins, users linked by `team`,
// and older accounts created by those admins without a `team` (same rules as
// loadBrokerageStructure). Never CASCADE_EXCLUDED_ROLES, never the performer.
async function findCascadeUsers(teams, performerId, session) {
  const teamIds = teams.map((t) => t._id);
  const adminIds = teams.map((t) => t.admin).filter(Boolean);
  const base = {
    role: { $nin: CASCADE_EXCLUDED_ROLES },
    _id: { $ne: performerId },
  };

  const direct = await User.find({
    ...base,
    $or: [
      { _id: { $in: adminIds } },
      { team: { $in: teamIds } },
      { createdBy: { $in: adminIds }, $or: NO_TEAM },
    ],
  })
    .select("_id role isActive")
    .session(session)
    .lean();

  // Older Office Admins (created by the Brokerage Admin, no `team`) → their members too
  const adminSet = new Set(adminIds.map(String));
  const legacyAdminIds = direct
    .filter((u) => u.role === "OfficeAdmin" && !adminSet.has(String(u._id)))
    .map((u) => u._id);
  const legacy = legacyAdminIds.length
    ? await User.find({
        ...base,
        createdBy: { $in: legacyAdminIds },
        $or: NO_TEAM,
      })
        .select("_id role isActive")
        .session(session)
        .lean()
    : [];

  const unique = new Map([...direct, ...legacy].map((u) => [String(u._id), u]));
  return [...unique.values()];
}

const statusMeta = (performerId, reason, now) => ({
  statusChangedAt: now,
  statusChangedBy: performerId,
  statusReason: reason,
});

async function deactivateCascade(root, performerId, reason, now, session) {
  // Brokerage → its ACTIVE teams go down with it (already-deactivated ones keep their own marker)
  const children =
    root.teamType === "franchise"
      ? await Team.find({
          teamType: "expansion",
          parentBrokerage: root._id,
          status: "Active",
        })
          .select("_id admin")
          .session(session)
          .lean()
      : [];

  const users = await findCascadeUsers(
    [root, ...children],
    performerId,
    session,
  );
  const userIds = users.filter((u) => u.isActive !== false).map((u) => u._id);
  const childIds = children.map((c) => c._id);
  const meta = statusMeta(performerId, reason, now);

  // updateOne/updateMany skip the Team pre-validate hook (no parent checks needed here)
  await Team.updateOne(
    { _id: root._id },
    { $set: { status: "Deactivated", deactivatedVia: null, ...meta } },
    { session },
  );
  if (childIds.length) {
    await Team.updateMany(
      { _id: { $in: childIds } },
      { $set: { status: "Deactivated", deactivatedVia: root._id, ...meta } },
      { session },
    );
  }
  if (userIds.length) {
    await User.updateMany(
      { _id: { $in: userIds } },
      {
        $set: { isActive: false, deactivatedVia: root._id },
      },
      { session },
    );
  }
  return { teamIds: childIds, userIds };
}

async function reactivateCascade(root, performerId, reason, now, session) {
  // Only what THIS deactivation switched off comes back
  const [children, users] = await Promise.all([
    root.teamType === "franchise"
      ? Team.find({ deactivatedVia: root._id })
          .select("_id")
          .session(session)
          .lean()
      : [],
    User.find({ deactivatedVia: root._id })
      .select("_id")
      .session(session)
      .lean(),
  ]);
  const childIds = children.map((c) => c._id);
  const userIds = users.map((u) => u._id);
  const meta = statusMeta(performerId, reason, now);

  await Team.updateOne(
    { _id: root._id },
    { $set: { status: "Active", deactivatedVia: null, ...meta } },
    { session },
  );
  if (childIds.length) {
    await Team.updateMany(
      { _id: { $in: childIds } },
      { $set: { status: "Active", deactivatedVia: null, ...meta } },
      { session },
    );
  }
  if (userIds.length) {
    await User.updateMany(
      { _id: { $in: userIds } },
      { $set: { isActive: true, deactivatedVia: null } },
      { session },
    );
  }
  return { teamIds: childIds, userIds };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// PATCH /api/teams/:id/status   body: { isActive: boolean, password, reason? }
exports.setTeamStatus = async (req, res) => {
  const { isActive, password, reason } = req.body || {};
  if (typeof isActive !== "boolean") {
    return sendError(res, "isActive must be true or false", 400);
  }

  try {
    // 400, not 401: a 401 would trigger the frontend's auto-logout
    if (!(await verifyPerformerPassword(req.user._id, password))) {
      return sendError(res, "Incorrect password", 400);
    }

    const filter = await editScopeFilter(req.user, req.params.id);
    const team =
      filter &&
      (await Team.findOne(filter)
        .select("teamType status admin parentBrokerage businessLegalName")
        .lean());
    if (!team) return sendError(res, EDIT_NOT_FOUND, 404);

    // Only Master Admin may change a brokerage (editScopeFilter already enforces
    // this for BrokerageAdmin; kept explicit for safety)
    if (team.teamType === "franchise" && req.user.role !== "Admin") {
      return sendError(res, EDIT_NOT_FOUND, 404);
    }

    const label = TEAM_TYPE_CONFIG[team.teamType]?.label || "Team";
    const targetStatus = isActive ? "Active" : "Deactivated";
    if (team.status === targetStatus) {
      return sendError(
        res,
        `This ${label.toLowerCase()} is already ${isActive ? "active" : "deactivated"}`,
        409,
      );
    }

    // A team can't be active under a deactivated brokerage
    if (isActive && team.teamType === "expansion") {
      const parent = await Team.findById(team.parentBrokerage)
        .select("status")
        .lean();
      if (parent?.status !== "Active") {
        return sendError(res, "Activate the brokerage first", 409);
      }
    }

    const note = str(reason, 500);
    const now = new Date();
    const session = await mongoose.startSession();
    let summary;
    try {
      await session.withTransaction(async () => {
        summary = isActive
          ? await reactivateCascade(team, req.user._id, note, now, session)
          : await deactivateCascade(team, req.user._id, note, now, session);
      });
    } finally {
      await session.endSession();
    }

    // After commit: tokens, push, live sockets (never throws)
    if (!isActive) await endUserSessions(summary.userIds);

    // Logs after commit — never fail the request because of logging.
    if (summary.userIds.length) {
      UserStatusLog.insertMany(
        summary.userIds.map((id) => ({
          targetUser: id,
          performedBy: req.user._id,
          performedByRole: req.user.role,
          action: isActive ? "activated" : "deactivated",
          previousStatus: !isActive,
          newStatus: isActive,
          reason: `Team/brokerage ${isActive ? "activated" : "deactivated"}`,
          ipAddress: req.ip,
          userAgent: req.get("User-Agent"),
        })),
      ).catch((e) => console.error("Cascade status log failed:", e));
    }
    AuditService.logActivity({
      entityType: "team",
      entityId: team._id,
      action: isActive ? "activated" : "deactivated",
      actionDetails: `${label} ${team.businessLegalName} ${isActive ? "activated" : "deactivated"} (${plural(summary.teamIds.length, "team")}, ${plural(summary.userIds.length, "user")})`,
      performedBy: req.user._id,
      ipAddress: req.ip,
      userAgent: req.get("User-Agent"),
    }).catch((e) => console.error("Team status audit failed:", e));

    const extra = [
      summary.teamIds.length && plural(summary.teamIds.length, "team"),
      summary.userIds.length && plural(summary.userIds.length, "user"),
    ]
      .filter(Boolean)
      .join(" and ");

    return sendSuccess(
      res,
      `${label} ${isActive ? "activated" : "deactivated"}${extra ? `. ${extra} ${isActive ? "activated" : "deactivated"} with it.` : "."}`,
      {
        status: targetStatus,
        teamsAffected: summary.teamIds.length,
        usersAffected: summary.userIds.length,
      },
    );
  } catch (err) {
    console.error("setTeamStatus failed:", err);
    return sendError(res, "Failed to update status", 500);
  }
};
