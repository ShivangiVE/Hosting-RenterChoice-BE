// Display name for the audit feed's performedBy — from fields already on the
// user doc (no extra queries). Vendors often have no preferredName.
//
// Order: preferredName → fullName → firstName + lastName → technicianName →
// company name (only if `company` is already a populated object on the doc).
// Never uses email or other personal fields.

// Only these are ever selected for the audit feed
const AUDIT_USER_FIELDS =
  "preferredName fullName firstName lastName technicianName role";

const clean = (v) => (typeof v === "string" ? v.trim() : "");

const getUserDisplayName = (user) => {
  if (!user || typeof user !== "object") return "";

  const fullFromParts = [clean(user.firstName), clean(user.lastName)]
    .filter(Boolean)
    .join(" ");

  const companyName =
    user.company && typeof user.company === "object"
      ? clean(user.company.companyName)
      : "";

  return (
    clean(user.preferredName) ||
    clean(user.fullName) ||
    fullFromParts ||
    clean(user.technicianName) ||
    companyName ||
    ""
  );
};

// performedBy shape for the feed / socket payload
const toPerformedBy = (id, user) =>
  id
    ? {
        _id: id,
        name: getUserDisplayName(user),
        preferredName: clean(user?.preferredName) || null,
        role: user?.role || null,
      }
    : null;

module.exports = { getUserDisplayName, toPerformedBy, AUDIT_USER_FIELDS };
