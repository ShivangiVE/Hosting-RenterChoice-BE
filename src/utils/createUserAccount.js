const User = require("../models/User");
const { createInviteToken, createUnusablePassword } = require("./inviteToken");

const LIMITS = {
  legalName: 100,
  preferredName: 100,
  fullName: 150,
  contactInfo: 30,
  emailSignature: 500,
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const PHONE_RE = /^\+?[0-9\s().-]{7,30}$/;

// Same email as a deactivated account → don't reveal its role/team
const INACTIVE_EMAIL_MESSAGE =
  "This email belongs to a deactivated account. Ask the Master Admin to reactivate it instead of creating a new user.";

const clean = (value) =>
  value === undefined || value === null ? "" : String(value).trim();

// requirePassword: false → invite flow; body.password is never read
const parseNewUserInput = (body = {}, { requirePassword = true } = {}) => {
  const legalName = clean(body.legalName);
  const preferredName = clean(body.preferredName);
  const fullName = clean(body.fullName);
  const contactInfo = clean(body.contactInfo);
  const emailSignature = clean(body.emailSignature);
  const email = clean(body.email).toLowerCase();
  const password =
    !requirePassword || body.password === undefined
      ? ""
      : String(body.password);

  if (!legalName) return { error: "Legal name is required" };
  if (!preferredName) return { error: "Preferred name is required" };
  if (!email) return { error: "Email is required" };
  if (!EMAIL_RE.test(email)) return { error: "Enter a valid email address" };
  if (requirePassword && !password) return { error: "Password is required" };
  if (contactInfo && !PHONE_RE.test(contactInfo)) {
    return { error: "Enter a valid work / contact number" };
  }

  const values = {
    legalName,
    preferredName,
    fullName,
    contactInfo,
    emailSignature,
  };
  for (const [field, max] of Object.entries(LIMITS)) {
    if (values[field].length > max) {
      return { error: `${field} must be ${max} characters or fewer` };
    }
  }

  return {
    data: {
      legalName,
      preferredName,
      email,
      ...(requirePassword && { password }),

      ...(fullName && { fullName }),
      ...(contactInfo && { contactInfo }),
      ...(emailSignature && { emailSignature }),
    },
  };
};

const toCreatedUser = (user) => ({
  _id: user._id,
  legalName: user.legalName,
  preferredName: user.preferredName,
  fullName: user.fullName,
  email: user.email,
  role: user.role,
  contactInfo: user.contactInfo,
  emailSignature: user.emailSignature,
});

// invite: true → no password from the admin; the user gets a one-time
// "set your password" token instead (caller sends the email after saving).
const createUserAccount = async (
  body,
  { role, createdBy, invite = false } = {},
) => {
  const { error, data } = parseNewUserInput(body, {
    requirePassword: !invite,
  });
  if (error) return { error, status: 400 };

  const existing = await User.findOne({ email: data.email })
    .select("isActive")
    .lean();
  if (existing && existing.isActive === false) {
    return {
      error: INACTIVE_EMAIL_MESSAGE,
      status: 409,
      code: "EMAIL_INACTIVE_USER",
    };
  }
  if (existing) {
    return { error: "User already exists", status: 409 };
  }

  const newInvite = invite ? createInviteToken() : null;

  try {
    const user = await User.create({
      ...data,
      ...(newInvite && {
        password: createUnusablePassword(),
        inviteTokenHash: newInvite.tokenHash,
        inviteExpires: newInvite.expiresAt,
      }),
      role,
      ...(createdBy && { createdBy }),
    });
    return newInvite ? { user, inviteToken: newInvite.token } : { user };
  } catch (err) {
    if (err?.code === 11000) {
      return { error: "User already exists", status: 409 };
    }
    if (err?.name === "ValidationError") {
      return { error: err.message, status: 400 };
    }
    throw err;
  }
};

module.exports = {
  EMAIL_RE,
  createUserAccount,
  parseNewUserInput,
  toCreatedUser,
  INACTIVE_EMAIL_MESSAGE,
};
