/**
 * Staff-bill checks shared by the vendor invoice / completion paths.
 * Kept free of service imports so those paths can use it without a
 * require cycle (staffBillService → notificationService → …).
 */
const Invoice = require("../models/Accounts/Invoice");

const STAFF_BILL_CONFLICT_MESSAGE =
  "Renter's Choice staff already created the bill for this work order.";
const STAFF_BILL_EXISTS = "STAFF_BILL_EXISTS";

/** True when staff created the bill for this work order */
async function workOrderHasStaffBill(workOrderId, session) {
  if (!workOrderId) return false;
  const query = Invoice.exists({ workOrder: workOrderId, source: "staff" });
  return Boolean(await (session ? query.session(session) : query));
}

/** 409 error the vendor paths throw / map (code STAFF_BILL_EXISTS) */
const staffBillConflict = () =>
  Object.assign(new Error(STAFF_BILL_CONFLICT_MESSAGE), {
    statusCode: 409,
    code: STAFF_BILL_EXISTS,
  });

module.exports = {
  workOrderHasStaffBill,
  staffBillConflict,
  STAFF_BILL_CONFLICT_MESSAGE,
  STAFF_BILL_EXISTS,
};
