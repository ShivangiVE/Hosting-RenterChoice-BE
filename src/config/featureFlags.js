/**
 * Backend feature flags — one place to switch features on/off in code
 * (not .env). Keep in sync with the FE flag of the same name.
 */

/**
 * Unit-level assignment for Work Orders, Service Agreements and Inspection
 * Requests (optional `unit` inside a multi-unit `building`).
 *
 * false → `unit` is stripped from create/update bodies (never stored) and
 *         `building` keeps today's handling exactly.
 * true  → `building` is validated (valid id, exists, in team scope) and an
 *         optional `unit` is validated with resolveUnitAssignment.
 */
const UNIT_LEVEL_ASSIGNMENT = true;

/**
 * Per-record access check for uploaded files, switched on per folder
 * (/api/files/access + batch, invoice file-url, and direct /uploads hits).
 *
 * Folder NOT listed → log-only: a denied caller still gets the signed URL,
 *   "file_access_would_deny" is logged (ids, role, folder only), and
 *   /uploads/<folder>/… is served as today.
 * Folder listed → denied callers get 404 ("file_access_denied" logged), and
 *   /uploads/<folder>/… is never served (HTML navigation → login page, else 404).
 *
 * Only FILE_ACCESS_ENFORCEABLE_FOLDERS count; anything else (e.g. the public
 * "avatars" / "advertising" tier) is ignored.
 */
const FILE_ACCESS_ENFORCEABLE_FOLDERS = Object.freeze([
  "Repair/invoices",
  "documents",
  "Repair/workOrders",
  "Repair/serviceAgreements",
  "Repair/tasks",
  "Repair/todos",
]);

const FILE_ACCESS_ENFORCE_FOLDERS = [];

// Uncomment when mobile app changes are deployed and we want to enforce per-record access for these folders.
// const FILE_ACCESS_ENFORCE_FOLDERS = [
//   "Repair/invoices", "Repair/tasks", "Repair/todos",
//   "documents", "Repair/workOrders", "Repair/serviceAgreements",
// ];

const ignoredFolders = FILE_ACCESS_ENFORCE_FOLDERS.filter(
  (f) => !FILE_ACCESS_ENFORCEABLE_FOLDERS.includes(f),
);
if (ignoredFolders.length) {
  console.warn(
    `FILE_ACCESS_ENFORCE_FOLDERS: ignoring non-enforceable folder(s): ${ignoredFolders.join(", ")}`,
  );
}

/**
 * Is per-record access enforced for this folder ("Repair/invoices", "documents", …)?
 * Case-insensitive, so "/uploads/repair/INVOICES/…" can't slip past on a
 * case-insensitive disk. Public folders always → false.
 */
const isEnforced = (folder) => {
  if (typeof folder !== "string" || !folder) return false;
  const f = folder.toLowerCase();
  return FILE_ACCESS_ENFORCE_FOLDERS.some(
    (listed) =>
      typeof listed === "string" &&
      listed.toLowerCase() === f &&
      FILE_ACCESS_ENFORCEABLE_FOLDERS.includes(listed),
  );
};

module.exports = {
  UNIT_LEVEL_ASSIGNMENT,
  FILE_ACCESS_ENFORCEABLE_FOLDERS,
  FILE_ACCESS_ENFORCE_FOLDERS,
  isEnforced,
};
