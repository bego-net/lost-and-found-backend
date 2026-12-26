/**
 * Safe backfill script for `normalizedCategory`.
 *
 * - Dry-run by default (reads only, writes nothing).
 * - Never modifies or deletes original `category` values.
 * - Pass `--apply` only after reviewing the dry-run summary.
 *
 * Usage:
 *   node scripts/backfillNormalizedCategories.js          # dry run
 *   node scripts/backfillNormalizedCategories.js --apply  # apply updates
 */
import "dotenv/config";
import mongoose from "mongoose";
import Item from "../models/Item.js";
import { getMongoDbName, getMongoConnectOptions } from "../config/db.js";
import { resolveNormalizedCategory } from "../utils/categoryCompatibility.js";

const APPLY = process.argv.includes("--apply");

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("ERROR: MONGO_URI is not set.");
    process.exit(1);
  }

  const dbName = getMongoDbName();
  console.log(`Mode: ${APPLY ? "APPLY (writes normalizedCategory only)" : "DRY-RUN (read-only)"} | dbName: ${dbName}`);
  await mongoose.connect(uri, getMongoConnectOptions({ serverSelectionTimeoutMS: 10000 }));
  console.log(`Connected database: ${mongoose.connection.db.databaseName}`);

  const items = await Item.find({})
    .select("_id title description category normalizedCategory")
    .lean();

  const summary = {};
  const ops = [];

  for (const item of items) {
    const nextNormalized = resolveNormalizedCategory(item);
    const key = `${item.category || "<empty>"} -> ${nextNormalized}`;
    summary[key] = (summary[key] || 0) + 1;

    if (item.normalizedCategory !== nextNormalized) {
      ops.push({
        updateOne: {
          filter: { _id: item._id },
          update: { $set: { normalizedCategory: nextNormalized } },
        },
      });
    }
  }

  console.log(`Total items scanned: ${items.length}`);
  console.log(`Items needing normalizedCategory update: ${ops.length}`);
  console.log("Mapping summary:", JSON.stringify(summary, null, 2));

  if (APPLY && ops.length > 0) {
    const result = await Item.bulkWrite(ops, { ordered: false });
    console.log("Bulk update result:", JSON.stringify(result, null, 2));
  } else if (!APPLY) {
    console.log("Dry-run complete. No documents were modified. Re-run with --apply to write.");
  }

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Backfill error:", err.message);
  process.exit(1);
});
