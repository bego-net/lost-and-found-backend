import "dotenv/config";
import mongoose from "mongoose";
import { getMongoDbName, getMongoConnectOptions } from "../config/db.js";

async function runReadOnlyAudit() {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("ERROR: MONGO_URI is not set in environment or .env file.");
    process.exit(1);
  }

  const dbName = getMongoDbName();
  const isAtlas = uri.includes("mongodb+srv://");
  console.log(`Connecting in read-only mode (Atlas SRV: ${isAtlas}, dbName: ${dbName})...`);

  try {
    await mongoose.connect(
      uri,
      getMongoConnectOptions({
        serverSelectionTimeoutMS: 8000,
        readPreference: "secondaryPreferred",
      })
    );

    const db = mongoose.connection.db;
    const items = db.collection("items");
    const matches = db.collection("matches");

    const totalItems = await items.countDocuments();

    // Actual category values and counts (exact raw values, including null/missing)
    const categoryCounts = await items
      .aggregate([
        { $group: { _id: "$category", count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } },
      ])
      .toArray();

    // Items with non-empty imageEmbeddings array containing at least one non-empty vector
    const withEmbeddings = await items.countDocuments({
      imageEmbeddings: {
        $elemMatch: {
          "embedding.0": { $exists: true },
        },
      },
    });

    // Items with imageEmbeddings entries present (even if vector empty)
    const withAnyEmbeddingField = await items.countDocuments({
      "imageEmbeddings.0": { $exists: true },
    });

    const withImages = await items.countDocuments({
      "images.0": { $exists: true },
    });

    const missingEmbeddings = totalItems - withEmbeddings;
    const totalMatches = await matches.countDocuments().catch(() => 0);

    // Existing MongoDB indexes
    const itemIndexes = await items.indexes();
    const matchIndexes = await matches.indexes().catch(() => []);

    // Report by type/status breakdown (read-only context)
    const typeCounts = await items
      .aggregate([
        { $group: { _id: { type: "$type", status: "$status" }, count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ])
      .toArray();

    // Check if normalizedCategory already exists on any items
    const withNormalizedCategory = await items.countDocuments({
      normalizedCategory: { $exists: true, $ne: null, $ne: "" },
    });

    console.log("\n=== READ-ONLY DATABASE CATEGORY AUDIT ===");
    console.log(
      JSON.stringify(
        {
          databaseName: db.databaseName,
          totalItems,
          withImages,
          withEmbeddings,
          withAnyEmbeddingField,
          missingEmbeddings,
          withNormalizedCategory,
          totalMatches,
          categories: categoryCounts.map((c) => ({
            category: c._id === undefined ? "<missing>" : c._id,
            count: c.count,
          })),
          typeStatusBreakdown: typeCounts.map((t) => ({
            type: t._id.type,
            status: t._id.status,
            count: t.count,
          })),
          itemIndexes,
          matchIndexes,
        },
        null,
        2
      )
    );
  } catch (error) {
    console.error("AUDIT_CONNECTION_ERROR:", error.name, error.message);
    process.exitCode = 2;
  } finally {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
}

runReadOnlyAudit();
