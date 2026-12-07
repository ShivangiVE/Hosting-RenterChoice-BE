# Chat — how it works (backend)

Four kinds of conversation share the `Conversation` model. Keep them separate: each has its own API, and old endpoints must never leak one kind into another.

| Kind | How to recognise it | API | Clients |
| --- | --- | --- | --- |
| Vendor ↔ RC | `type: "group"`, `kind: null`, `portfolio: null`; `workOrder` or `serviceAgreement` set, or neither (general chat) | Vendor: `/api/conversations`, `/api/messages`, socket. Staff: `/api/vendor-chats` | Vendor web + mobile, staff web (WO / SA Communication tab) |
| Vendor ↔ Tenant | `type: "direct"` with `workOrder` | `/api/conversations`, `/api/messages`, socket | Vendor / tenant |
| Owner ↔ RC | `owner` + `portfolio` set (support chat) | `/api/owner-chats`, owner list via `/api/clerk-chats/owner-inbox` | Owner web + mobile, staff (Building / Portfolio tab) |
| Inspection Clerk ↔ Owner | `kind: "clerk"` | `/api/clerk-chats` only | Clerk + owner web + mobile |

## Files

- Routes / controllers: `src/routes/communication/*`, `src/controllers/communication/{conversation,message,clerkChatController,vendorChatController}.js`
- Services: `src/services/{ownerChatService,ownerChatNotifier,clerkChatService,vendorChatService,vendorChatNotifier}.js`
- Access: `src/utils/conversationAccess.js` (shared gate, socket join), `clerkChatScope.js`, `vendorChatAccess.js`, `vendorChatStaff.js`
- Policy: `src/domain/chatPolicy.js` (closed work order rules)
- Socket: `socket.js` (`join_conversation`, `send_message`, `new_message`, `typing`)
- Notifications: `src/constants/notifications/{ownerChat,clerkChat,vendorChat}.js`
- Roles: `src/constants/roles.js` → `VENDOR_CHAT_STAFF_ROLES` (InternalTeam, OfficeAdmin), `VENDOR_CHAT_SEND_ROLES` / `VENDOR_CHAT_READ_ROLES` (Admin + staff)

## Rules that must not break

1. **Vendor responses are frozen.** `/api/conversations*`, `/api/messages` and socket payloads keep their shape (mobile depends on them). Staff-only fields (`unread`, `lastReadAt`) are projected out for every role except Owner.
2. **Vendor ↔ RC staff:** a new vendor chat gets the vendor, active in-scope InternalTeam / OfficeAdmin (scope = who can see the WO / SA / vendor's company), and all Admins. Existing chats: staff added with `$addToSet` only, never removed. Staff can also read/reply by record scope even if not a participant (added on first reply).
3. **Clerk chats:** only the clerk starts one (IR assigned to them, or WO they created). Read-only for both sides when the IR / WO is closed, reassigned, unassigned, removed, or the owner lost access (`canSend` + `closedReason`, computed per request). IR reassignment moves the chat to the new clerk (`onInspectionRequestReassigned`, called from `updateInspectionRequest`); the old clerk gets 404.
4. **Closed work order:** tenant chats are blocked; vendor ↔ RC (RepairsTeam, InternalTeam, OfficeAdmin, Admin) stays open.
5. **Access failures → 404 "Chat not found"**, never details. Staff of another office never see another office's chats.
6. **Notifications never contain message text.** One unread notification per chat per user. Clerk-chat categories never send email (forced off server-side); vendor-chat email is off by default.
7. **Messages:** text trimmed, max 2000; `clientId` (`^[A-Za-z0-9_-]{1,64}$`) makes retries idempotent; 20 messages / minute per user.

## Notification types

| Type | To | Opens |
| --- | --- | --- |
| OWNER_CHAT_MESSAGE / OWNER_CHAT_REPLY | staff / owner | owner chat |
| CLERK_CHAT_FROM_CLERK / CLERK_CHAT_FROM_OWNER | owner / clerk | clerk chat |
| VENDOR_CHAT_MESSAGE | in-scope staff (Admins as fallback) | WO / SA page `?chat=<id>` |
| VENDOR_CHAT_REPLY | vendor | vendor chat |

## Scripts (dry run by default; `--apply` to change; never delete)

| Script | Purpose |
| --- | --- |
| `scripts/createClerkChatIndexes.js` | Clerk-chat indexes (Conversation, InspectionRequest, WorkOrder) |
| `scripts/syncClerkChatAssignees.js` | Move IR clerk chats to the current assignee |
| `scripts/createVendorChatIndexes.js` | Conversation `workOrder` / `serviceAgreement` partial indexes |
| `scripts/syncVendorChatStaff.js` | Add missing in-scope staff to existing vendor chats |

## Known open items

- IR building / unit change does not update clerk chats (old building's owner keeps access) — fix before production.
- Vendor `VENDOR_CHAT_REPLY` is not cleared when the vendor opens the chat.
- Old RepairsTeam participants can still reply through the old APIs.
- General vendor chats (no WO / SA) have no staff screen yet (planned: Company contact card).
