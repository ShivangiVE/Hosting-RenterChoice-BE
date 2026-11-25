const { getVendorEntityConfig } = require("./vendorEntityRegistry");

exports.assertVendorAccepted = (workOrder) => {
  if (workOrder.vendorResponse !== "accepted") {
    const err = new Error(
      "Work order must be accepted before performing this action",
    );
    err.statusCode = 403;
    throw err;
  }
};


const idOf = (v) => (v && v._id ? v._id : v);
const sameId = (a, b) => a != null && b != null && String(idOf(a)) === String(idOf(b));

/**
 * Vendor may see this work order (same rule as GET /work-orders/:id):
 * direct vendor, in vendorResponses (any response), or a member of the
 * assigned company. Works with populated or plain ids.
 */
exports.vendorCanAccessWorkOrder = (workOrder, user) => {
  if (!workOrder || !user) return false;
  if (sameId(workOrder.vendor, user._id)) return true;
  if (workOrder.vendorResponses?.some((r) => sameId(r.user, user._id))) {
    return true;
  }
  return Boolean(user.company) && sameId(workOrder.assignedCompany, user.company);
};

/**
 * Vendor may see this service agreement (same rule as
 * GET /service-agreements/:id): direct vendor or in vendorResponses.
 */
exports.vendorCanAccessServiceAgreement = (serviceAgreement, user) => {
  if (!serviceAgreement || !user) return false;
  if (sameId(serviceAgreement.vendor, user._id)) return true;
  return Boolean(
    serviceAgreement.vendorResponses?.some((r) => sameId(r.user, user._id)),
  );
};

exports.assertVendorCanAccessDocument = async (document, userId) => {
  const isOwner = document.uploadedBy?.toString() === userId.toString();

  const isVendorWorkOrder =
    document.workOrder &&
    document.workOrder.vendor &&
    document.workOrder.vendor.toString() === userId.toString();

  let isVendorEntity = isVendorWorkOrder;
  if (!isVendorEntity && document.sourceType && document.sourceId) {
    const config = getVendorEntityConfig(document.sourceType);
    if (config) {
      const entity = await config.model
        .findById(document.sourceId)
        .select("vendor");
      isVendorEntity = entity?.vendor?.toString() === userId.toString();
    }
  }

  if (!isOwner && !isVendorEntity) {
    const err = new Error("You do not have access to this document");
    err.statusCode = 403;
    throw err;
  }
};
