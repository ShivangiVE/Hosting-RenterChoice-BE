const { getIO } = require("../../socket");
const { createNotification } = require("./notificationService");
const { scheduleAcceptDeclineReminder } = require("./workOrderReminderService");

// Moved unchanged from workOrderController (create / reassign + vendor catch-up)

// Shared fan-out notifier
async function notifyVendorAssigned(workOrder, vendorIds) {
  await Promise.all(
    vendorIds.map((vendorId) =>
      createNotification({
        user: vendorId,
        role: "Vendor",
        type: "WORK_ORDER_ASSIGNED",
        title: "New Work Order Available",
        message: `A new work order (${workOrder.workOrderNumber}) is available. Please Accept or Decline.`,
        entityType: "WorkOrder",
        entityId: workOrder._id,
      }),
    ),
  );

  const io = getIO();
  vendorIds.forEach((vendorId) => {
    io.to(`user:${vendorId.toString()}`).emit("vendor:new-work-order", {
      workOrderId: workOrder._id,
      workOrderNumber: workOrder.workOrderNumber,
    });
  });

  // ── REMINDER ENGINE: every 24h for 2 business days until they respond ──
  await Promise.all(
    vendorIds.map((vendorId) =>
      scheduleAcceptDeclineReminder(workOrder, vendorId),
    ),
  );
}

// Shared fan-out notifier for Service Agreements (mirrors notifyVendorAssigned for WorkOrder)
async function notifyVendorAssignedSA(serviceAgreement, vendorIds) {
  await Promise.all(
    vendorIds.map((vendorId) =>
      createNotification({
        user: vendorId,
        role: "Vendor",
        type: "SERVICE_AGREEMENT_ASSIGNED",
        title: "New Service Agreement Available",
        message: `A new service agreement (${serviceAgreement.serviceAgreementNumber}) is available. Please Accept or Decline.`,
        entityType: "ServiceAgreement",
        entityId: serviceAgreement._id,
      }),
    ),
  );

  const io = getIO();
  vendorIds.forEach((vendorId) => {
    io.to(`user:${vendorId.toString()}`).emit("vendor:new-service-agreement", {
      serviceAgreementId: serviceAgreement._id,
      serviceAgreementNumber: serviceAgreement.serviceAgreementNumber,
    });
  });
}

module.exports = { notifyVendorAssigned, notifyVendorAssignedSA };
