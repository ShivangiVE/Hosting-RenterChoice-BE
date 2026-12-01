// One-off: end the sessions of owners who have portfolios but none Active.
//   node scripts/revokeLockedOutOwners.js            dry run, prints counts only
//   node scripts/revokeLockedOutOwners.js --apply    sets sessionsRevokedAt = now
// No emails, nothing else is changed. Safe to run again.
require("dotenv").config();
const mongoose = require("mongoose");
const Portfolio = require("../src/models/Portfolio");
const User = require("../src/models/User");
const { getPasswordChangedAt } = require("../src/utils/markPasswordChanged");

const run = async ({ apply = false } = {}) => {
  // Same rule as login (assertOwnerPortfolioActive)
  const lockedOut = await Portfolio.aggregate([
    { $unwind: "$owners" },
    {
      $group: {
        _id: "$owners",
        active: { $sum: { $cond: [{ $eq: ["$status", "Active"] }, 1, 0] } },
      },
    },
    { $match: { active: 0 } },
  ]);
  const filter = {
    _id: { $in: lockedOut.map((o) => o._id) },
    role: "Owner",
  };

  const [owners, noStatus] = await Promise.all([
    User.countDocuments(filter),
    Portfolio.countDocuments({ status: { $exists: false } }),
  ]);
  console.log(`Owners with portfolios but none Active: ${owners}`);
  console.log(`Portfolios without a status (count as not Active): ${noStatus}`);

  if (!apply) {
    console.log("Dry run, nothing written. Use --apply to write.");
    return { owners, updated: 0 };
  }

  const result = await User.updateMany(filter, {
    $set: { sessionsRevokedAt: getPasswordChangedAt() },
  });
  console.log(`Updated: ${result.modifiedCount}`);
  return { owners, updated: result.modifiedCount };
};

const main = async () => {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => !["--apply", "--dry-run"].includes(a));
  if (unknown.length || args.length > 1) {
    throw new Error("Usage: revokeLockedOutOwners.js [--dry-run | --apply]");
  }
  // Loading the models must not create collections or indexes
  mongoose.set("autoIndex", false);
  mongoose.set("autoCreate", false);
  await mongoose.connect(process.env.MONGO_URI);
  try {
    await run({ apply: args[0] === "--apply" });
  } finally {
    await mongoose.disconnect();
  }
};

if (require.main === module) {
  main().catch((err) => {
    console.error("revokeLockedOutOwners failed:", err?.name || "Error");
    process.exit(1);
  });
}

module.exports = { run };
