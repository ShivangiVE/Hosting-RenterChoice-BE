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
const UNIT_LEVEL_ASSIGNMENT = false;

module.exports = { UNIT_LEVEL_ASSIGNMENT };
