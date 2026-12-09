const INTERNAL_TEAM = "InternalTeam";

const TEAM_ROLES = [
  "AccountsTeam",
  "RepairsTeam",
  "LeaseTeam",
  "MarketingTeam",
  "LandlordsTeam",
  "InspectionClerk",
  INTERNAL_TEAM,
];

const BROKERAGE_ROLES = [
  "BrokerageAdmin",
  "BrokerageAccounts",
  "BrokerageUser",
];

const BROKERAGE_STAFF_ROLES = BROKERAGE_ROLES.filter(
  (role) => role !== "BrokerageAdmin",
);

const INTERNAL_ROLES = [
  "Admin",
  ...BROKERAGE_ROLES,
  "OfficeAdmin",
  ...TEAM_ROLES,
];

const ACCOUNTS_ROLES = [
  "Admin",
  "BrokerageAdmin",
  "BrokerageAccounts",
  "BrokerageUser",
  "OfficeAdmin",
  "AccountsTeam",
  "LeaseTeam",
  "LandlordsTeam",
  INTERNAL_TEAM,
];

const ALLOWED_INTERNAL_ROLES = [...INTERNAL_ROLES];

// Work order routes — internal team only (no BrokerageAdmin access to ops)
const WORK_ORDER_ROLES = ["Admin", "OfficeAdmin", ...TEAM_ROLES];

// Work order + vendor combined
const WORK_ORDER_AND_VENDOR_ROLES = [...WORK_ORDER_ROLES, "Vendor"];

const ALL_ROLES = [...INTERNAL_ROLES, "Vendor", "Owner", "Tenant"];

const INTERNAL_TEAM_ROLES = [INTERNAL_TEAM];

// Who can approve / reject owner repair requests.
// Other roles are paused for now — switch to "RepairsTeam" here when they return.
const OWNER_REQUEST_REVIEWER_ROLES = ["OfficeAdmin", "InternalTeam"];

// Who can approve a vendor's company payment info change
const PAYMENT_INFO_REVIEWER_ROLES = ["Admin", "OfficeAdmin", "InternalTeam"];

// Who can be a Licensed Property Manager: Team Admins + internal team users
const LPM_ELIGIBLE_ROLES = ["OfficeAdmin", ...TEAM_ROLES];

// RC side of vendor ↔ RC chats (POST /api/conversations); change here only
const VENDOR_CHAT_STAFF_ROLES = ["InternalTeam", "OfficeAdmin"];

// Staff who may list / read / reply to vendor chats in WO / SA details →
// Communication (/api/vendor-chats). Widen READ here only.
const VENDOR_CHAT_SEND_ROLES = ["Admin", ...VENDOR_CHAT_STAFF_ROLES];
const VENDOR_CHAT_READ_ROLES = VENDOR_CHAT_SEND_ROLES;

// Who can create a bill for a vendor company from the Company Ledger
// (internal roles that can open company pages and have Accounts access;
// no brokerage roles for now)
const BILL_CREATE_ROLES = [
  "Admin",
  "OfficeAdmin",
  "AccountsTeam",
  "LeaseTeam",
  "LandlordsTeam",
  INTERNAL_TEAM,
];

// Who can create / change / remove team users (Office Admin routes)
const TEAM_MANAGER_ROLES = ["Admin", "BrokerageAdmin", "OfficeAdmin"];

// Temporary Team Admin cover ("Acting Admin", My Team → Promote). Who the
// original Team Admin may promote — widen here only (must stay ⊆ TEAM_ROLES).
const ADMIN_DELEGATION_ELIGIBLE_ROLES = [INTERNAL_TEAM];

// Lower admins allowed to run a scoped force password reset (when enabled)
const FORCE_RESET_SCOPED_ADMIN_ROLES = ["BrokerageAdmin", "OfficeAdmin"];

// Roles each lower admin may force-reset (never their own role or above)
const FORCE_RESET_TARGET_ROLES = {
  BrokerageAdmin: [...BROKERAGE_STAFF_ROLES, "OfficeAdmin", ...TEAM_ROLES],
  OfficeAdmin: [...TEAM_ROLES],
};

// Display names only (emails, messages, audit text). Never compare or store
// these: role values stay as they are. Roles not listed show their value.
const ROLE_LABELS = {
  BrokerageAdmin: "Brokerage Admin",
  OfficeAdmin: "Team Admin",
  BrokerageAccounts: "Brokerage Accounts",
  BrokerageUser: "Brokerage User",
  AccountsTeam: "Team Accounts",
  RepairsTeam: "Repair User",
  LeaseTeam: "Lease User",
  MarketingTeam: "Marketing User",
  LandlordsTeam: "Landlord User",
  InspectionClerk: "Inspection Clerk",
  InternalTeam: "Team User",
};

const roleLabel = (role) =>
  Object.prototype.hasOwnProperty.call(ROLE_LABELS, role) ? ROLE_LABELS[role] : role;

module.exports = {
  INTERNAL_TEAM,
  INTERNAL_TEAM_ROLES,
  TEAM_ROLES,
  BROKERAGE_ROLES,
  BROKERAGE_STAFF_ROLES,
  INTERNAL_ROLES,
  ACCOUNTS_ROLES,
  BILL_CREATE_ROLES,
  ALLOWED_INTERNAL_ROLES,
  WORK_ORDER_ROLES,
  WORK_ORDER_AND_VENDOR_ROLES,
  ALL_ROLES,
  OWNER_REQUEST_REVIEWER_ROLES,
  PAYMENT_INFO_REVIEWER_ROLES,
  LPM_ELIGIBLE_ROLES,
  VENDOR_CHAT_STAFF_ROLES,
  VENDOR_CHAT_SEND_ROLES,
  VENDOR_CHAT_READ_ROLES,
  TEAM_MANAGER_ROLES,
  ADMIN_DELEGATION_ELIGIBLE_ROLES,
  FORCE_RESET_SCOPED_ADMIN_ROLES,
  FORCE_RESET_TARGET_ROLES,
  ROLE_LABELS,
  roleLabel,
};
