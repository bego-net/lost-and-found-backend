import express from "express";
import fs from "fs";
import Item from "../models/Item.js";
import { protect } from "../middleware/authMiddleware.js";
import upload from "../middleware/upload.js";
import cloudUpload from "../middleware/cloudUpload.js";
import { createItem, normalizeImagePath } from "../controllers/itemController.js";
import { processItemImagesWithFailures } from "../services/visionService.js";
import {
  enqueueFailedEmbeddings,
  cancelRetryJobsForItem,
} from "../services/embeddingRetryService.js";
import { getItemMatches, refreshItemMatches } from "../controllers/aiController.js";
import {
  computeAndStoreMatches,
  invalidateMatchesForItem,
  sanitizeItemForResponse,
} from "../services/hybridMatcher.js";
import { resolveNormalizedCategory } from "../utils/categoryCompatibility.js";

const router = express.Router();

/**
 * Check Cloudinary env vars lazily so ESM import hoisting never freezes false
 * before dotenv loads. Does not alter upload storage or behavior.
 */
export function isCloudinaryConfigured(env = process.env) {
  return (
    Boolean(env.CLOUDINARY_CLOUD_NAME) &&
    Boolean(env.CLOUDINARY_API_KEY) &&
    Boolean(env.CLOUDINARY_API_SECRET)
  );
}

const itemUpload = {
  array: (fieldName, maxCount) => (req, res, next) => {
    const activeUpload = isCloudinaryConfigured() ? cloudUpload : upload;
    return activeUpload.array(fieldName, maxCount)(req, res, next);
  },
};

function toPublicImagePath(filePath) {
  if (!filePath) return null;
  if (/^https?:\/\//i.test(filePath)) return filePath;
  const normalized = filePath.replace(/\\/g, "/");
  if (normalized.startsWith("uploads/")) return `/${normalized}`;
  if (normalized.includes("/uploads/")) {
    return normalized.slice(normalized.indexOf("/uploads/"));
  }
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

/* =====================================================
   CREATE ITEM
===================================================== */
router.post("/", protect, itemUpload.array("images", 5), createItem);

/* =====================================================
   SEARCH ITEMS
===================================================== */
router.get("/search", async (req, res) => {
  try {
    const { query } = req.query;

    if (!query || query.trim() === "") {
      return res.json({ items: [] });
    }

    const regex = new RegExp(query, "i");

    const items = await Item.find({
      $or: [
        { title: regex },
        { description: regex },
        { category: regex },
        { location: regex },
        { type: regex },
      ],
    })
      .populate("user", "name profileImage role email")
      .sort({ createdAt: -1 });

    res.json({ items });

  } catch (error) {
    console.error("Search Error:", error);
    res.status(500).json({ message: "Server error" });
  }
});

/* =====================================================
   GET ALL ITEMS
===================================================== */
router.get("/", async (req, res) => {
  try {
    const { search, type, category, location, status, page = 1, limit = 50 } = req.query;

    const queryObj = {};
    const andConditions = [];

    if (search && search.trim() !== "") {
      const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      andConditions.push({
        $or: [
          { title: regex },
          { description: regex },
          { location: regex },
          { category: regex },
          { normalizedCategory: regex },
        ],
      });
    }

    if (location && location.trim() !== "") {
      const locRegex = new RegExp(location.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      andConditions.push({ location: locRegex });
    }

    if (type === "lost" || type === "found") {
      queryObj.type = type;
    }

    if (category && category !== "all") {
      const catLower = category.trim().toLowerCase();
      andConditions.push({
        $or: [
          { category: new RegExp(`^${catLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
          { normalizedCategory: catLower },
        ],
      });
    }

    if (andConditions.length > 0) {
      queryObj.$and = andConditions;
    }

    if (status) {
      queryObj.status = status;
    } else {
      queryObj.status = { $ne: "returned" };
    }

    const skip = (page - 1) * limit;

    const items = await Item.find(queryObj)
      .populate("user", "name profileImage role email")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit));

    const total = await Item.countDocuments(queryObj);

    res.json({
      page: Number(page),
      limit: Number(limit),
      total,
      items,
    });

  } catch (error) {
    console.error("Get All Error:", error);
    res.status(500).json({ message: "Server error" });
  }
});

/* =====================================================
   GET SINGLE ITEM
===================================================== */
router.get("/:id", async (req, res) => {
  try {
    const item = await Item.findById(req.params.id)
      .populate("user", "name profileImage role email");

    if (!item) {
      return res.status(404).json({ message: "Item not found" });
    }

    res.json({ item });

  } catch (error) {
    console.error("Get Item Error:", error);
    res.status(500).json({ message: "Server error" });
  }
});

/* =====================================================
   GET AI MATCHES FOR ITEM
===================================================== */
router.get("/:id/matches", getItemMatches);

/* =====================================================
   REFRESH AI MATCHES FOR ITEM
===================================================== */
router.post("/:id/refresh-matches", protect, refreshItemMatches);

/* =====================================================
   UPDATE ITEM
===================================================== */
router.put("/:id", protect, itemUpload.array("images", 5), async (req, res) => {
  try {
    const item = await Item.findById(req.params.id).select("+imageEmbeddings");

    if (!item) {
      return res.status(404).json({ message: "Item not found" });
    }

    if (item.user.toString() !== req.user._id.toString() && req.user.role !== "admin") {
      return res.status(403).json({ message: "Unauthorized" });
    }

    const updateData = { ...req.body };

    // Prevent clients from directly overwriting derived or internal fields
    delete updateData.images;
    delete updateData.imageEmbeddings;
    delete updateData.normalizedCategory;
    delete updateData.existingImages;
    delete updateData.replaceImages;
    delete updateData.user;

    if (req.body.latitude !== undefined && req.body.latitude !== "") {
      const parsedLat = Number(req.body.latitude);
      updateData.latitude = Number.isFinite(parsedLat) ? parsedLat : item.latitude;
    } else {
      updateData.latitude = item.latitude;
    }

    if (req.body.longitude !== undefined && req.body.longitude !== "") {
      const parsedLng = Number(req.body.longitude);
      updateData.longitude = Number.isFinite(parsedLng) ? parsedLng : item.longitude;
    } else {
      updateData.longitude = item.longitude;
    }

    // Recompute normalizedCategory while preserving original category value
    const nextCategory = updateData.category ?? item.category;
    const nextTitle = updateData.title ?? item.title;
    const nextDescription = updateData.description ?? item.description;
    updateData.normalizedCategory = resolveNormalizedCategory({
      category: nextCategory,
      title: nextTitle,
      description: nextDescription,
    });

    // Synchronize images and embeddings when images are added, removed, or replaced
    const hasNewFiles = Array.isArray(req.files) && req.files.length > 0;
    const hasExistingImagesParam = req.body.existingImages !== undefined;
    const shouldReplace = req.body.replaceImages === "true" || req.body.replaceImages === true;

    let imagesChanged = false;
    let retainedImages = Array.isArray(item.images) ? [...item.images] : [];

    if (hasExistingImagesParam) {
      let requestedExisting = [];
      try {
        requestedExisting = Array.isArray(req.body.existingImages)
          ? req.body.existingImages
          : JSON.parse(req.body.existingImages);
      } catch {
        requestedExisting = [];
      }
      const allowedSet = new Set(item.images || []);
      const uniqueRequested = Array.isArray(requestedExisting)
        ? Array.from(
            new Set(
              requestedExisting.filter(
                (url) => typeof url === "string" && allowedSet.has(url)
              )
            )
          )
        : [];
      retainedImages = uniqueRequested;
      const prevSet = new Set(item.images || []);
      imagesChanged =
        retainedImages.length !== prevSet.size ||
        retainedImages.some((url) => !prevSet.has(url));
    } else if (shouldReplace && hasNewFiles) {
      retainedImages = [];
      imagesChanged = true;
    }

    const newImages = hasNewFiles
      ? req.files
          .map((file) => toPublicImagePath(file?.path))
          .filter((url) => typeof url === "string" && url.length > 0)
      : [];

    if (newImages.length > 0 || imagesChanged) {
      const finalImages = shouldReplace
        ? newImages
        : [...retainedImages, ...newImages];

      updateData.images = finalImages;

      // Keep embeddings ONLY for images that remain in finalImages
      const finalSet = new Set(finalImages);
      const retainedEmbeddings = (item.imageEmbeddings || []).filter(
        (emb) =>
          emb &&
          finalSet.has(emb.imageUrl) &&
          Array.isArray(emb.embedding) &&
          emb.embedding.length > 0
      );

      // Cancel any pending retry jobs for images that were removed or replaced
      const removedImages = (item.images || []).filter((url) => !finalSet.has(url));
      if (removedImages.length > 0) {
        await cancelRetryJobsForItem(req.params.id, removedImages);
      }

      // Generate embeddings ONLY for newly uploaded images
      let addedEmbeddings = [];
      let failedNewUrls = [];
      if (newImages.length > 0) {
        try {
          const resVision = await processItemImagesWithFailures(newImages);
          addedEmbeddings = resVision.embeddings;
          failedNewUrls = resVision.failedUrls;
        } catch (visionErr) {
          console.error("Vision Service Error during item update:", visionErr);
          failedNewUrls = [...newImages];
        }
      }

      updateData.imageEmbeddings = [...retainedEmbeddings, ...addedEmbeddings];

      if (failedNewUrls.length > 0) {
        await enqueueFailedEmbeddings(req.params.id, failedNewUrls);
      }
    }

    const updatedItem = await Item.findByIdAndUpdate(req.params.id, updateData, {
      new: true,
      runValidators: true,
    });

    // Clear stale matches & cache immediately (and for affected counterparts)
    await invalidateMatchesForItem(req.params.id);

    // Recompute matches asynchronously so response stays fast
    const itemId = req.params.id;
    setImmediate(async () => {
      try {
        const freshItem = await Item.findById(itemId).select("+imageEmbeddings").lean();
        if (freshItem && freshItem.status !== "returned") {
          await computeAndStoreMatches(freshItem);
        }
      } catch (bgErr) {
        console.error("[ItemRoutes] Background rematch after update failed:", bgErr);
      }
    });

    res.json({
      message: "Item updated successfully",
      item: sanitizeItemForResponse(updatedItem),
    });

  } catch (error) {
    console.error("Update Error:", error);
    res.status(500).json({
      message: "Server error",
      error: error.message,
    });
  }
});

/* =====================================================
   DELETE SINGLE IMAGE
===================================================== */
router.delete("/:id/image", protect, async (req, res) => {
  try {
    const { image } = req.body;

    if (!image || typeof image !== "string") {
      return res.status(400).json({ message: "Image URL or path is required" });
    }

    const item = await Item.findById(req.params.id).select("+imageEmbeddings");

    if (!item) {
      return res.status(404).json({ message: "Item not found" });
    }

    if (item.user.toString() !== req.user._id.toString() && req.user.role !== "admin") {
      return res.status(403).json({ message: "Unauthorized" });
    }

    const filePath = normalizeImagePath(image);
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    item.images = (item.images || []).filter((img) => img !== image);
    item.imageEmbeddings = (item.imageEmbeddings || []).filter(
      (emb) => emb?.imageUrl !== image && item.images.includes(emb?.imageUrl)
    );

    await item.save();
    await cancelRetryJobsForItem(item._id, [image]);

    // Clear stale matches & cache, then recompute asynchronously
    await invalidateMatchesForItem(item._id);
    const itemId = item._id;
    setImmediate(async () => {
      try {
        const freshItem = await Item.findById(itemId).select("+imageEmbeddings").lean();
        if (freshItem && freshItem.status !== "returned") {
          await computeAndStoreMatches(freshItem);
        }
      } catch (bgErr) {
        console.error("[ItemRoutes] Background rematch after image delete failed:", bgErr);
      }
    });

    res.json({
      message: "Image deleted successfully",
      images: item.images,
    });

  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

/* =====================================================
   DELETE ITEM
===================================================== */
router.delete("/:id", protect, async (req, res) => {
  try {
    const item = await Item.findById(req.params.id);

    if (!item) {
      return res.status(404).json({ message: "Item not found" });
    }

    if (item.user.toString() !== req.user._id.toString() && req.user.role !== "admin") {
      return res.status(403).json({ message: "Unauthorized" });
    }

    /* DELETE LOCAL IMAGES */
    await Promise.all(
      item.images.map((image) => {
        const filePath = normalizeImagePath(image);
        if (!filePath || !fs.existsSync(filePath)) return Promise.resolve();
        return fs.promises.unlink(filePath).catch(() => null);
      })
    );

    await cancelRetryJobsForItem(item._id, null);
    await invalidateMatchesForItem(item._id);
    await item.deleteOne();

    res.json({ message: "Item and images deleted successfully" });

  } catch (error) {
    console.error("Delete Error:", error);
    res.status(500).json({ message: "Server error" });
  }
});

/* =====================================================
   CLAIM ITEM
===================================================== */
router.post("/:id/claim", protect, async (req, res) => {
  try {
    const item = await Item.findById(req.params.id);
    if (!item) return res.status(404).json({ message: "Item not found" });

    item.status = "claimed";
    await item.save();

    res.json({ message: "Item claimed successfully", item: sanitizeItemForResponse(item) });
  } catch (error) {
    console.error("Claim Error:", error);
    res.status(500).json({ message: "Server error" });
  }
});

/* =====================================================
   MARK AS RETURNED
===================================================== */
router.post("/:id/return", protect, async (req, res) => {
  try {
    const item = await Item.findById(req.params.id);
    if (!item) return res.status(404).json({ message: "Item not found" });

    // Only owner or admin can mark as returned
    if (item.user.toString() !== req.user._id.toString() && req.user.role !== "admin") {
      return res.status(403).json({ message: "Unauthorized" });
    }

    item.status = "returned";
    await item.save();
    await invalidateMatchesForItem(item._id);

    res.json({ message: "Item marked as returned", item: sanitizeItemForResponse(item) });
  } catch (error) {
    console.error("Return Error:", error);
    res.status(500).json({ message: "Server error" });
  }
});

/* =====================================================
   CONFIRM RECEIVED
===================================================== */
router.post("/:id/received", protect, async (req, res) => {
  try {
    const item = await Item.findById(req.params.id);
    if (!item) return res.status(404).json({ message: "Item not found" });

    // Only owner can confirm receipt
    if (item.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    item.status = "returned";
    await item.save();
    await invalidateMatchesForItem(item._id);

    res.json({ message: "Item confirmed received", item: sanitizeItemForResponse(item) });
  } catch (error) {
    console.error("Received Error:", error);
    res.status(500).json({ message: "Server error" });
  }
});

export default router;
