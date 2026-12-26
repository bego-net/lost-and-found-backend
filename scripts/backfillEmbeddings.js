/**
 * Safe backfill script for missing CLIP image embeddings.
 *
 * - Dry-run by default (reads only, writes nothing, does not call vision service).
 * - Only generates embeddings for images that do not already have a stored embedding.
 * - Requires the Python vision service running at VISION_SERVICE_URL (default http://localhost:8000).
 *
 * Usage:
 *   node scripts/backfillEmbeddings.js          # dry run
 *   node scripts/backfillEmbeddings.js --apply  # generate and store missing embeddings
 */
import "dotenv/config";
import mongoose from "mongoose";
import Item from "../models/Item.js";
import { getMongoDbName, getMongoConnectOptions } from "../config/db.js";
import { generateEmbeddingForImage, getVisionConfig } from "../services/visionService.js";

const APPLY = process.argv.includes("--apply");

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("ERROR: MONGO_URI is not set.");
    process.exit(1);
  }

  const dbName = getMongoDbName();
  const visionConfig = getVisionConfig();
  console.log(
    `Mode: ${APPLY ? "APPLY (generates missing embeddings only)" : "DRY-RUN (read-only)"} | dbName: ${dbName} | visionUrl: ${visionConfig.url}`
  );
  await mongoose.connect(uri, getMongoConnectOptions({ serverSelectionTimeoutMS: 10000 }));
  console.log(`Connected database: ${mongoose.connection.db.databaseName}`);

  const items = await Item.find({ "images.0": { $exists: true } })
    .select("_id title images +imageEmbeddings")
    .lean();

  let itemsMissing = 0;
  let totalImagesMissing = 0;
  let generatedCount = 0;

  for (const item of items) {
    const existingUrls = new Set(
      (item.imageEmbeddings || [])
        .filter((e) => Array.isArray(e.embedding) && e.embedding.length > 0)
        .map((e) => e.imageUrl)
    );

    const missingUrls = (item.images || []).filter((url) => url && !existingUrls.has(url));
    if (missingUrls.length === 0) continue;

    itemsMissing++;
    totalImagesMissing += missingUrls.length;

    if (!APPLY) continue;

    const existingValid = (item.imageEmbeddings || []).filter(
      (e) => Array.isArray(e.embedding) && e.embedding.length > 0 && item.images.includes(e.imageUrl)
    );

    const newEmbeddings = [];
    for (const url of missingUrls) {
      const emb = await generateEmbeddingForImage(url);
      if (emb) {
        newEmbeddings.push(emb);
        generatedCount++;
      }
    }

    if (newEmbeddings.length > 0) {
      await Item.updateOne(
        { _id: item._id },
        { $set: { imageEmbeddings: [...existingValid, ...newEmbeddings] } }
      );
      console.log(`Updated item ${item._id} (${item.title}): +${newEmbeddings.length} embeddings`);
    }
  }

  console.log(
    JSON.stringify(
      {
        scannedItemsWithImages: items.length,
        itemsMissingEmbeddings: itemsMissing,
        totalImagesMissing,
        generatedCount: APPLY ? generatedCount : 0,
      },
      null,
      2
    )
  );

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Embedding backfill error:", err.message);
  process.exit(1);
});
