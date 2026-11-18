const User = require("../models/User");
const Team = require("../models/Team");
const { createInviteToken } = require("./inviteToken");
const { sendTeamAdminInviteEmail } = require("../services/emailService");

// Shown in the invite email and on the set-password page
const ROLE_LABELS = {
  BrokerageAdmin: "Brokerage Admin",
  OfficeAdmin: "Team Admin",
  BrokerageAccounts: "Brokerage Accounts",
  BrokerageUser: "Brokerage User",
  AccountsTeam: "Accounts Team",
  RepairsTeam: "Repairs Team",
  LeaseTeam: "Lease Team",
  MarketingTeam: "Marketing Team",
  LandlordsTeam: "Landlords Team",
  InspectionClerk: "Inspection Clerk",
  InternalTeam: "Internal Team",
};

// Fields a resend needs (inviteTokenHash is select:false on the schema)
const INVITE_SELECT =
  "email preferredName role team createdBy isActive inviteAcceptedAt +inviteTokenHash";

const NO_PENDING_INVITE = "This user doesn't have a pending invitation";
const ALREADY_ACCEPTED = "This user has already set their password";

const frontendUrl = () =>
  (process.env.FRONTEND_URL || process.env.CLIENT_URL || "").replace(
    /\/+$/,
    "",
  );

const buildInviteLink = (token) =>
  `${frontendUrl()}/accept-invite?token=${encodeURIComponent(token)}`;

// The user's own team, else their creator's team (brokerage / office)
async function resolveInviteTeamName(user) {
  let teamId = user.team;
  if (!teamId && user.createdBy) {
    const creator = await User.findById(user.createdBy).select("team").lean();
    teamId = creator?.team;
  }
  if (!teamId) return "";
  const team = await Team.findById(teamId).select("businessLegalName").lean();
  return team?.businessLegalName || "";
}

// Never throws: an email failure must not fail a committed create/resend.
// The token and link are never logged.
async function trySendUserInvite({ user, token }) {
  try {
    const teamName = (await resolveInviteTeamName(user)) || "your team";
    await sendTeamAdminInviteEmail({
      to: user.email,
      name: user.preferredName,
      teamName,
      roleLabel: ROLE_LABELS[user.role] || user.role,
      link: buildInviteLink(token),
    });
    return true;
  } catch (err) {
    console.error("User invite email failed:", err?.message || err);
    return false;
  }
}

// New one-time token for a still-pending invite (the old link stops working).
// Atomic: returns null if the invite was accepted meanwhile.
async function reissueInvite(user) {
  const invite = createInviteToken();
  const result = await User.updateOne(
    {
      _id: user._id,
      inviteAcceptedAt: null,
      inviteTokenHash: { $exists: true },
    },
    {
      $set: {
        inviteTokenHash: invite.tokenHash,
        inviteExpires: invite.expiresAt,
      },
    },
  );
  return result.matchedCount ? invite.token : null;
}

// `user` must be loaded with INVITE_SELECT and already scope-checked.
// Returns { ok, status, message } for the controller to send.
async function resendUserInvite(user) {
  if (user.inviteAcceptedAt) {
    return { ok: false, status: 400, message: ALREADY_ACCEPTED };
  }
  if (!user.inviteTokenHash) {
    return { ok: false, status: 400, message: NO_PENDING_INVITE };
  }
  if (user.isActive === false) {
    return {
      ok: false,
      status: 400,
      message:
        "This user is deactivated. Activate them before resending the invitation.",
    };
  }

  const token = await reissueInvite(user);
  if (!token) return { ok: false, status: 400, message: ALREADY_ACCEPTED };

  const sent = await trySendUserInvite({ user, token });
  if (!sent) {
    return {
      ok: false,
      status: 502,
      message: "Could not send the invitation email",
    };
  }
  return { ok: true, status: 200, message: `Invitation re-sent to ${user.email}` };
}

// createTeam-style message for a create that sends an invite.
// `labelOrRole` may be a role ("BrokerageAccounts" → "Brokerage Accounts").
const createdWithInviteMessage = (labelOrRole, email, inviteEmailSent) => {
  const label = ROLE_LABELS[labelOrRole] || labelOrRole;
  return inviteEmailSent
    ? `${label} created. An invitation email was sent to ${email}.`
    : `${label} created, but the invitation email could not be sent. Use "Resend invite".`;
};

const isInvitePending = (user) =>
  Boolean(user.inviteTokenHash) && !user.inviteAcceptedAt;

// List rows: adds invitePending and drops the hash (never sent to the client).
// inviteAcceptedAt is dropped too unless the list already returned it.
const withInvitePending = (user, { keepAcceptedAt = false } = {}) => {
  const { inviteTokenHash, inviteAcceptedAt, ...rest } = user;
  return {
    ...rest,
    ...(keepAcceptedAt && { inviteAcceptedAt }),
    invitePending: isInvitePending({ inviteTokenHash, inviteAcceptedAt }),
  };
};

module.exports = {
  ROLE_LABELS,
  INVITE_SELECT,
  buildInviteLink,
  trySendUserInvite,
  reissueInvite,
  resendUserInvite,
  createdWithInviteMessage,
  isInvitePending,
  withInvitePending,
};
