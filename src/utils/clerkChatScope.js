const Building = require("../models/Building");
const Portfolio = require("../models/Portfolio");
const InspectionRequest = require("../models/InspectionRequest");
const WorkOrder = require("../models/WorkOrder");
const User = require("../models/User");
const { getOwnerDocumentScope } = require("./ownerDocumentScope");
const { toSearchRegex } = require("./stringUtils");

/**
 * Clerk chats: Inspection Clerk ↔ owner (tenant later) about one source:
 *   - an Inspection Request assigned to the clerk, or
 *   - a Work Order the clerk created.
 * Owners = owners of the ACTIVE portfolio of the source's building (same
 * rule as owner documents / owner chats). Everything is resolved per call;
 * nothing about access or "closed" is stored.
 */

const CLERK_CHAT_KIND = "clerk";
const PARTICIPANT_TYPES = ["owner", "tenant"];

const idOf = (v) =>
  v == null ? null : String(typeof v === "object" && v._id ? v._id : v);
const sameId = (a, b) => idOf(a) === idOf(b);
const unique = (ids) => [...new Set(ids.filter(Boolean).map(idOf))];

const isClerkChat = (conversation) => conversation?.kind === CLERK_CHAT_KIND;

// ─── Sources ────────────────────────────────────────────────────────────────
const SOURCES = {
  inspectionRequest: {
    model: InspectionRequest,
    numberField: "inspectionNumber",
    clerkField: "assignedTo",
    label: "inspection request",
  },
  workOrder: {
    model: WorkOrder,
    numberField: "workOrderNumber",
    clerkField: "createdBy",
    label: "work order",
  },
};
const sourceFields = (type) =>
  `building unit status ${SOURCES[type].numberField} ${SOURCES[type].clerkField}`;

/** { type, id } of a chat (exactly one is set) */
const sourceOf = (c) =>
  c.inspectionRequest
    ? { type: "inspectionRequest", id: idOf(c.inspectionRequest) }
    : c.workOrder
      ? { type: "workOrder", id: idOf(c.workOrder) }
      : null;

/** The clerk's IR / WO (any status), or null */
const findClerkSource = async (clerkId, type, id) => {
  const { model, clerkField } = SOURCES[type];
  const doc = await model
    .findOne({ _id: id, [clerkField]: clerkId })
    .select(sourceFields(type))
    .lean();
  return doc ? { type, doc } : null;
};

/** IRs / WOs by id, as Map(id → doc) per type */
const loadSources = async (chats) => {
  const ids = { inspectionRequest: [], workOrder: [] };
  chats.forEach((c) => {
    const src = sourceOf(c);
    if (src) ids[src.type].push(src.id);
  });
  const result = { inspectionRequest: new Map(), workOrder: new Map() };
  await Promise.all(
    Object.keys(ids).map(async (type) => {
      const list = unique(ids[type]);
      if (!list.length) return;
      const rows = await SOURCES[type].model
        .find({ _id: { $in: list } })
        .select(sourceFields(type))
        .lean();
      rows.forEach((r) => result[type].set(idOf(r._id), r));
    }),
  );
  return result;
};

const sourceDTO = (type, doc) =>
  doc
    ? {
        _id: doc._id,
        number: doc[SOURCES[type].numberField] || "",
        status: doc.status || null,
      }
    : null;

// ─── Places (building / unit) ───────────────────────────────────────────────
const PLACE_FIELDS =
  "buildingAbbreviation unitNumber parentBuilding portfolio formData.address formData.buildingName";

/** Map(id → building) for these ids, plus the parents of any units */
const loadPlaces = async (ids) => {
  const map = new Map();
  const list = unique(ids);
  if (!list.length) return map;
  const rows = await Building.find({ _id: { $in: list } })
    .select(PLACE_FIELDS)
    .lean();
  rows.forEach((b) => map.set(idOf(b._id), b));

  const parents = unique(rows.map((b) => b.parentBuilding)).filter(
    (id) => !map.has(id),
  );
  if (parents.length) {
    const extra = await Building.find({ _id: { $in: parents } })
      .select(PLACE_FIELDS)
      .lean();
    extra.forEach((b) => map.set(idOf(b._id), b));
  }
  return map;
};

// Complex: "Edwards – 12 Main St"; unit: "12 Main St - Unit 4" (as owner chats)
const buildingLabel = (b) => {
  const address = b?.formData?.address || "";
  const name = b?.formData?.buildingName || b?.buildingAbbreviation || "";
  return (
    [...new Set([name, address].filter(Boolean))].join(" – ") ||
    "Address not set"
  );
};
const unitLabel = (u, parentAddress) =>
  [
    u?.formData?.address || parentAddress || "Address not set",
    u?.unitNumber && `Unit ${u.unitNumber}`,
  ]
    .filter(Boolean)
    .join(" - ");

const placeLabel = (places, buildingId, unitId) => {
  const building = places.get(idOf(buildingId));
  if (unitId) {
    const unit = places.get(idOf(unitId));
    if (unit) return unitLabel(unit, building?.formData?.address);
  }
  return building ? buildingLabel(building) : "Address not set";
};

const placeDTO = (places, buildingId, unitId) => {
  const building = places.get(idOf(buildingId));
  const unit = unitId ? places.get(idOf(unitId)) : null;
  return {
    building: buildingId
      ? { _id: buildingId, label: building ? buildingLabel(building) : "Address not set" }
      : null,
    unit: unitId
      ? {
          _id: unitId,
          label: unit
            ? unitLabel(unit, building?.formData?.address)
            : "Address not set",
        }
      : null,
    placeLabel: placeLabel(places, buildingId, unitId),
  };
};

// ─── Owners ─────────────────────────────────────────────────────────────────
/** Owner scope has the building (and the unit, when there is one) */
const scopeHasPlace = (scope, buildingId, unitId) => {
  const has = (id) => scope.buildingIds.some((x) => sameId(x, id));
  return has(buildingId) && (!unitId || has(unitId));
};

/** Active Owner user whose ACTIVE portfolio holds this building / unit */
const isOwnerOfPlace = async (ownerId, buildingId, unitId) => {
  const owner = await User.exists({ _id: ownerId, role: "Owner", isActive: true });
  if (!owner) return false;
  return scopeHasPlace(await getOwnerDocumentScope(ownerId), buildingId, unitId);
};

const personName = (u) =>
  u?.preferredName ||
  [u?.firstName, u?.lastName].filter(Boolean).join(" ") ||
  "";

// ─── Access / state ─────────────────────────────────────────────────────────
/**
 * Clerk: the chat's clerk; for an IR chat also its CURRENT assignee (a
 * reassignment moves the chat; this check blocks the old clerk even when
 * the move did not run, e.g. the IR was unassigned).
 * Owner: the chat's contact while the building / unit is in their scope.
 * Anyone else: no. `ownerScope` may be passed to save a query.
 */
const canAccessClerkChat = async (user, conversation, ownerScope) => {
  if (!isClerkChat(conversation) || !user) return false;
  if (user.role === "InspectionClerk") {
    if (!sameId(conversation.clerk, user._id)) return false;
    const src = sourceOf(conversation);
    if (!src) return false; // callers must select inspectionRequest / workOrder
    if (src.type === "workOrder") return true; // WO creator never changes
    return Boolean(
      await InspectionRequest.exists({ _id: src.id, assignedTo: user._id }),
    );
  }
  if (user.role === "Owner") {
    if (
      conversation.participantType !== "owner" ||
      !sameId(conversation.contact, user._id)
    ) {
      return false;
    }
    const scope = ownerScope || (await getOwnerDocumentScope(user._id));
    return scopeHasPlace(scope, conversation.building, conversation.unit);
  }
  return false;
};

/** Owner side of a clerk chat as a Conversation filter (lists, sockets) */
const ownerClerkChatFilter = (ownerId, { buildingIds }) => ({
  kind: CLERK_CHAT_KIND,
  participantType: "owner",
  contact: ownerId,
  building: { $in: buildingIds },
  $or: [{ unit: null }, { unit: { $in: buildingIds } }],
});

const CLOSED = {
  SOURCE_CLOSED: (label) => `This chat is closed because the ${label} is closed.`,
  REASSIGNED: () =>
    "This chat is closed because the inspection request was reassigned.",
  UNASSIGNED: () =>
    "This chat is paused because no inspection clerk is assigned to this inspection request.",
  SOURCE_REMOVED: (label) =>
    `This chat is closed because the ${label} is no longer available.`,
  OWNER_NO_ACCESS: () =>
    "This chat is closed because the owner no longer has access to this property.",
};
const blocked = (reason, label) => ({
  canSend: false,
  closedReason: { reason, message: CLOSED[reason](label) },
});
const OPEN = { canSend: true, closedReason: null };

/**
 * Can this chat take messages (both sides)? Pure: pass the source doc and
 * the contact's owner scope.
 */
const evaluateChatState = (conversation, sourceDoc, contactScope) => {
  const src = sourceOf(conversation);
  const label = src ? SOURCES[src.type].label : "inspection request";
  if (!src || !sourceDoc) return blocked("SOURCE_REMOVED", label);
  if (sourceDoc.status === "closed") return blocked("SOURCE_CLOSED", label);
  if (
    src.type === "inspectionRequest" &&
    !sameId(sourceDoc.assignedTo, conversation.clerk)
  ) {
    return blocked(sourceDoc.assignedTo ? "REASSIGNED" : "UNASSIGNED", label);
  }
  if (
    conversation.participantType === "owner" &&
    !scopeHasPlace(contactScope, conversation.building, conversation.unit)
  ) {
    return blocked("OWNER_NO_ACCESS", label);
  }
  return OPEN;
};

/** Map(chatId → state) for many chats (lists): batched lookups */
const getChatStates = async (chats) => {
  const [sources, scopes] = await Promise.all([
    loadSources(chats),
    (async () => {
      const contacts = unique(
        chats.filter((c) => c.participantType === "owner").map((c) => c.contact),
      );
      const entries = await Promise.all(
        contacts.map(async (id) => [id, await getOwnerDocumentScope(id)]),
      );
      return new Map(entries);
    })(),
  ]);
  const states = new Map();
  chats.forEach((c) => {
    const src = sourceOf(c);
    const doc = src ? sources[src.type].get(src.id) : null;
    states.set(
      idOf(c._id),
      evaluateChatState(c, doc, scopes.get(idOf(c.contact)) || { buildingIds: [] }),
    );
  });
  return { states, sources };
};

// ─── Contacts (start screen) ────────────────────────────────────────────────
/**
 * Who the clerk may start a chat with: owners of the buildings / units of
 * their open IRs (assigned) and open WOs (created). Closed ones are hidden.
 * Tenants: none yet (no tenant ↔ building link).
 */
const listClerkContacts = async (clerk, { participantType, search, limit }) => {
  if (participantType === "tenant") return { contacts: [], hasMore: false };

  const open = { status: { $ne: "closed" } };
  const [irs, wos] = await Promise.all([
    InspectionRequest.find({ assignedTo: clerk._id, ...open })
      .select(sourceFields("inspectionRequest"))
      .lean(),
    WorkOrder.find({ createdBy: clerk._id, ...open })
      .select(sourceFields("workOrder"))
      .lean(),
  ]);
  const sources = [
    ...irs.map((doc) => ({ type: "inspectionRequest", doc })),
    ...wos.map((doc) => ({ type: "workOrder", doc })),
  ];
  if (!sources.length) return { contacts: [], hasMore: false };

  const places = await loadPlaces(
    sources.flatMap(({ doc }) => [doc.building, doc.unit]),
  );
  // A building's portfolio; a unit-like building uses its parent's
  const portfolioOf = (buildingId) => {
    const b = places.get(idOf(buildingId));
    if (!b) return null;
    return b.parentBuilding
      ? places.get(idOf(b.parentBuilding))?.portfolio || null
      : b.portfolio || null;
  };

  const portfolios = await Portfolio.find({
    _id: { $in: unique(sources.map(({ doc }) => portfolioOf(doc.building))) },
    status: { $ne: "Deactivated" },
  })
    .select("owners")
    .lean();
  const ownersByPortfolio = new Map(
    portfolios.map((p) => [idOf(p._id), unique(p.owners || [])]),
  );
  const owners = await User.find({
    _id: { $in: unique(portfolios.flatMap((p) => p.owners || [])) },
    role: "Owner",
    isActive: true,
  })
    .select("preferredName firstName lastName")
    .lean();
  const ownerById = new Map(owners.map((o) => [idOf(o._id), o]));

  const rows = [];
  for (const { type, doc } of sources) {
    const ownerIds = ownersByPortfolio.get(idOf(portfolioOf(doc.building))) || [];
    for (const ownerId of ownerIds) {
      const owner = ownerById.get(ownerId);
      if (!owner) continue;
      const ownerName = personName(owner) || "Owner";
      const place = placeLabel(places, doc.building, doc.unit);
      const number = doc[SOURCES[type].numberField] || "";
      const isIR = type === "inspectionRequest";
      rows.push({
        participantType: "owner",
        ownerId: owner._id,
        ownerName,
        buildingId: doc.building,
        unitId: doc.unit || null,
        label: `${ownerName} – ${place}${number ? ` · ${number}` : ""}`,
        placeLabel: place,
        sourceType: type,
        number,
        inspectionRequestId: isIR ? doc._id : null,
        irStatus: isIR ? doc.status : null,
        workOrderId: isIR ? null : doc._id,
        woStatus: isIR ? null : doc.status,
      });
    }
  }

  const term = typeof search === "string" ? search.trim().slice(0, 100) : "";
  const rx = term ? toSearchRegex(term) : null;
  const filtered = (rx ? rows.filter((r) => rx.test(r.label)) : rows).sort(
    (a, b) => a.label.localeCompare(b.label),
  );
  return {
    contacts: filtered.slice(0, limit),
    hasMore: filtered.length > limit,
  };
};

module.exports = {
  CLERK_CHAT_KIND,
  PARTICIPANT_TYPES,
  SOURCES,
  idOf,
  sameId,
  unique,
  isClerkChat,
  sourceOf,
  sourceDTO,
  findClerkSource,
  loadPlaces,
  placeDTO,
  scopeHasPlace,
  isOwnerOfPlace,
  personName,
  canAccessClerkChat,
  ownerClerkChatFilter,
  evaluateChatState,
  getChatStates,
  blocked,
  listClerkContacts,
};
