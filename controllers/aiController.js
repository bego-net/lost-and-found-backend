import Item from "../models/Item.js";
import Match from "../models/Match.js";
import { computeAndStoreMatches, sanitizeItemForResponse } from "../services/hybridMatcher.js";
import { matchCache } from "../services/cacheService.js";

/**
 * Perform hybrid vision + metadata matching on a new item and persist candidate matches
 */
export const findMatches = async (newItem) => {
  try {
    const result = await computeAndStoreMatches(newItem);
    matchCache.delete(`matches_${newItem._id}`);
    return result;
  } catch (error) {
    console.error("[AiController] findMatches Error:", error);
    return { matches: [], notifications: [], metrics: null };
  }
};

/**
 * Controller: GET /api/items/:id/matches
 * Retrieves stored AI-suggested matches for an item (utilizes Memory Cache)
 */
export const getItemMatches = async (req, res) => {
  try {
    const { id } = req.params;
    const cacheKey = `matches_${id}`;

    // Check memory cache first
    const cachedResponse = matchCache.get(cacheKey);
    if (cachedResponse) {
      return res.json(cachedResponse);
    }

    const item = await Item.findById(id).select("+imageEmbeddings").lean();
    if (!item) {
      return res.status(404).json({ message: "Item not found" });
    }

    // Fetch stored matches from Match collection (imageEmbeddings excluded by schema select: false)
    let matches = await Match.find({ sourceItem: id })
      .populate({
        path: "targetItem",
        select: "-imageEmbeddings",
        populate: { path: "user", select: "name profileImage email" },
      })
      .sort({ overallScore: -1 })
      .limit(10)
      .lean();

    // If no stored matches exist yet, run on-demand calculation
    if (!matches || matches.length === 0) {
      await computeAndStoreMatches(item);
      matches = await Match.find({ sourceItem: id })
        .populate({
          path: "targetItem",
          select: "-imageEmbeddings",
          populate: { path: "user", select: "name profileImage email" },
        })
        .sort({ overallScore: -1 })
        .limit(10)
        .lean();
    }

    const sourceIdStr = item._id.toString();
    const sourceUserStr = item.user ? item.user.toString() : null;

    // Defense-in-depth: exclude null, returned, self, or same-user target items
    const formattedMatches = matches
      .filter((m) => {
        const target = m.targetItem;
        if (!target) return false;
        if (target.status === "returned") return false;
        if (target._id && target._id.toString() === sourceIdStr) return false;
        const targetUserId = target.user?._id || target.user;
        if (sourceUserStr && targetUserId && targetUserId.toString() === sourceUserStr) {
          return false;
        }
        return true;
      })
      .map((m) => ({
        _id: m._id,
        item: sanitizeItemForResponse(m.targetItem),
        similarity: m.overallScore,
        scores: {
          overallScore: m.overallScore,
          visionScore: m.visionScore,
          textScore: m.textScore,
          categoryScore: m.categoryScore,
          locationScore: m.locationScore,
          dateScore: m.dateScore,
        },
        matchedAt: m.createdAt,
      }));

    const responsePayload = {
      itemId: id,
      totalMatches: formattedMatches.length,
      matches: formattedMatches,
    };

    // Store in cache for 10 minutes
    matchCache.set(cacheKey, responsePayload, 600000);

    res.json(responsePayload);
  } catch (error) {
    console.error("[AiController] getItemMatches Error:", error);
    res.status(500).json({ message: "Failed to retrieve matches", error: error.message });
  }
};

/**
 * Controller: POST /api/items/:id/refresh-matches
 * Re-computes hybrid AI matches for an item on demand and flushes cache
 */
export const refreshItemMatches = async (req, res) => {
  try {
    const { id } = req.params;

    const item = await Item.findById(id).select("+imageEmbeddings").lean();
    if (!item) {
      return res.status(404).json({ message: "Item not found" });
    }

    const { matches, metrics } = await computeAndStoreMatches(item);

    // Invalidate cache
    matchCache.delete(`matches_${id}`);

    res.json({
      message: "Matches recalculated successfully",
      itemId: id,
      totalMatches: matches.length,
      matches,
      metrics,
    });
  } catch (error) {
    console.error("[AiController] refreshItemMatches Error:", error);
    res.status(500).json({ message: "Failed to refresh matches", error: error.message });
  }
};
