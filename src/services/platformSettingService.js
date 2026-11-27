const PlatformSetting = require("../models/Settings/PlatformSetting");

const FORCE_RESET_KEY = "forceReset.lowerAdmins";

// Default OFF: lower admins can't force-reset until Master Admin enables it
const FORCE_RESET_DEFAULTS = Object.freeze({
  allowBrokerageAdmins: false,
  allowTeamAdmins: false,
});

const toForceResetSettings = (value) => ({
  allowBrokerageAdmins: value?.allowBrokerageAdmins === true,
  allowTeamAdmins: value?.allowTeamAdmins === true,
});

async function getForceResetSettings() {
  const doc = await PlatformSetting.findOne({ key: FORCE_RESET_KEY }).lean();
  return doc ? toForceResetSettings(doc.value) : { ...FORCE_RESET_DEFAULTS };
}

// patch: { allowBrokerageAdmins?, allowTeamAdmins? } (booleans, already validated)
async function updateForceResetSettings(patch, userId) {
  const before = await getForceResetSettings();
  const after = toForceResetSettings({ ...before, ...patch });

  const doc = await PlatformSetting.findOneAndUpdate(
    { key: FORCE_RESET_KEY },
    { $set: { value: after, updatedBy: userId } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();

  return { before, after, settingId: doc._id };
}

// Is the scoped force reset enabled for this lower-admin role?
const isForceResetAllowedFor = (settings, role) =>
  (role === "BrokerageAdmin" && settings.allowBrokerageAdmins) ||
  (role === "OfficeAdmin" && settings.allowTeamAdmins);

module.exports = {
  getForceResetSettings,
  updateForceResetSettings,
  isForceResetAllowedFor,
};
