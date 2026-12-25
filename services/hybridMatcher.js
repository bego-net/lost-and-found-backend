import Item from "../models/Item.js";
import Match from "../models/Match.js";
import { matchCache } from "./cacheService.js";
import {
  resolveNormalizedCategory,
  areCategoriesCompatible,
  computeCategoryScore,
  buildCategoryPreFilter,
} from "../utils/categoryCompatibility.js";

/**
 * Remove imageEmbeddings from an item object before returning it in API responses.
 */
export function sanitizeItemForResponse(item) {
  if (!item) return item;
  const plain = typeof item.toObject === "function" ? item.toObject() : { ...item };
  delete plain.imageEmbeddings;
  return plain;
}

/**
 * Text token similarity using Jaccard index
 */
function quickTextSimilarity(text1 = "", text2 = "") {
  const words1 = text1.toLowerCase().split(/\s+/).filter((w) => w.length > 1);
  const words2 = text2.toLowerCase().split(/\s+/).filter((w) => w.length > 1);

  if (!words1.length || !words2.length) return 0;

  const set1 = new Set(words1);
  const set2 = new Set(words2);
  let intersection = 0;

  for (const word of set1) {
    if (set2.has(word)) intersection++;
  }

  const union = new Set([...words1, ...words2]).size;
  return union > 0 ? intersection / union : 0;
}

/**
 * Haversine formula to compute distance in km between two geo points
 */
function haversineDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Compute location similarity score (0.0 to 1.0)
 */
function computeLocationScore(itemA, itemB) {
  if (
    itemA.latitude != null &&
    itemA.longitude != null &&
    itemB.latitude != null &&
    itemB.longitude != null
  ) {
    const distKm = haversineDistance(
      itemA.latitude,
      itemA.longitude,
      itemB.latitude,
      itemB.longitude
    );
    // 0km -> 1.0, 50km or more -> 0.0
    return Math.max(0, 1 - distKm / 50);
  }

  // Fallback to text matching on location string
  return quickTextSimilarity(itemA.location || "", itemB.location || "");
}

/**
 * Compute date proximity score (0.0 to 1.0)
 */
function computeDateScore(itemA, itemB) {
  const dateA = new Date(itemA.dateLostOrFound || itemA.createdAt).getTime();
  const dateB = new Date(itemB.dateLostOrFound || itemB.createdAt).getTime();

  if (isNaN(dateA) || isNaN(dateB)) return 0.5;

  const diffDays = Math.abs(dateA - dateB) / (1000 * 60 * 60 * 24);
  // 0 days -> 1.0, 30 days or more -> 0.0
  return Math.max(0, 1 - diffDays / 30);
}

/**
 * L2-normalize an embedding vector safely.
 * Returns null if the vector is invalid or zero-length.
 */
export function normalizeEmbedding(embedding) {
  if (!Array.isArray(embedding) || embedding.length === 0) return null;

  let sumSq = 0;
  for (let i = 0; i < embedding.length; i++) {
    const v = embedding[i];
    if (typeof v !== "number" || !Number.isFinite(v)) return null;
    sumSq += v * v;
  }

  const norm = Math.sqrt(sumSq);
  if (norm === 0 || !Number.isFinite(norm)) return null;

  // Skip re-allocation if vector is already unit-normalized
  if (Math.abs(norm - 1) < 1e-6) {
    return embedding;
  }

  return embedding.map((v) => v / norm);
}

/**
 * Extract valid, unit-normalized embedding vectors from an item.
 */
function extractNormalizedEmbeddings(item) {
  if (!Array.isArray(item?.imageEmbeddings)) return [];
  const vectors = [];
  for (const entry of item.imageEmbeddings) {
    const norm = normalizeEmbedding(entry?.embedding);
    if (norm) vectors.push(norm);
  }
  return vectors;
}

/**
 * Compute cosine similarity between two unit-normalized vectors in Node.js.
 * Returns null if dimensions mismatch.
 */
export function cosineSimilarityUnit(vecA, vecB) {
  if (!vecA || !vecB || vecA.length === 0 || vecA.length !== vecB.length) {
    return null;
  }
  let dot = 0;
  for (let i = 0; i < vecA.length; i++) {
    dot += vecA[i] * vecB[i];
  }
  if (!Number.isFinite(dot)) return null;
  return Math.max(0, Math.min(1, dot));
}

/**
 * Calculate maximum pairwise cosine similarity between target embeddings and candidate embeddings.
 * Supports multiple images per item.
 *
 * @param {number[][]} targetEmbeddings Unit-normalized target vectors
 * @param {number[][]} candidateEmbeddings Unit-normalized candidate vectors
 * @returns {{ similarity: number, comparisons: number, hasValidComparison: boolean }}
 */
export function computeMaxCosineSimilarity(targetEmbeddings = [], candidateEmbeddings = []) {
  if (!targetEmbeddings.length || !candidateEmbeddings.length) {
    return { similarity: 0, comparisons: 0, hasValidComparison: false };
  }

  let maxSim = -1;
  let comparisons = 0;

  for (const tVec of targetEmbeddings) {
    for (const cVec of candidateEmbeddings) {
      const sim = cosineSimilarityUnit(tVec, cVec);
      if (sim !== null) {
        comparisons++;
        if (sim > maxSim) maxSim = sim;
      }
    }
  }

  if (comparisons === 0) {
    return { similarity: 0, comparisons: 0, hasValidComparison: false };
  }

  return {
    similarity: Math.max(0, Math.min(1, maxSim)),
    comparisons,
    hasValidComparison: true,
  };
}

/**
 * Score a single pair of items (used internally by computeHybridMatches).
 */
function scoreCandidatePair(newItem, candidate, targetNormCat, candNormCat, targetEmbeddings) {
  // 1. Text Similarity Score (0 to 1)
  const titleScore = quickTextSimilarity(newItem.title, candidate.title);
  const descScore = quickTextSimilarity(newItem.description, candidate.description);
  const textScore = titleScore * 0.6 + descScore * 0.4;

  // 2. Category Score (0 to 1) using strict normalized categories
  const categoryScore = computeCategoryScore(targetNormCat, candNormCat);

  // 3. Location Score (0 to 1)
  const locationScore = computeLocationScore(newItem, candidate);

  // 4. Date Score (0 to 1)
  const dateScore = computeDateScore(newItem, candidate);

  // 5. Image Similarity via Node.js cosine similarity (Option B)
  const candidateEmbeddings = extractNormalizedEmbeddings(candidate);
  const cosineResult = computeMaxCosineSimilarity(targetEmbeddings, candidateEmbeddings);
  const useVisionWeights = cosineResult.hasValidComparison;
  const imageSimilarity = useVisionWeights ? cosineResult.similarity : 0;

  // Dynamic Weighting Strategy (preserving 60% image / 40% text)
  let overallScore = 0;
  let compositeTextSimilarity = 0;

  if (useVisionWeights) {
    compositeTextSimilarity =
      textScore * 0.50 +
      categoryScore * 0.25 +
      locationScore * 0.15 +
      dateScore * 0.10;

    overallScore = imageSimilarity * 0.60 + compositeTextSimilarity * 0.40;
  } else {
    // Text-only fallback weights: 45% Text, 25% Category, 20% Location, 10% Date
    compositeTextSimilarity =
      textScore * 0.45 +
      categoryScore * 0.25 +
      locationScore * 0.20 +
      dateScore * 0.10;
    overallScore = compositeTextSimilarity;
  }

  return {
    comparisons: cosineResult.comparisons,
    useVisionWeights,
    scores: {
      overallScore: Math.round(overallScore * 100),
      visionScore: Math.round(imageSimilarity * 100),
      textScore: Math.round(compositeTextSimilarity * 100),
      titleScore: Math.round(titleScore * 100),
      descriptionScore: Math.round(descScore * 100),
      categoryScore: Math.round(categoryScore * 100),
      locationScore: Math.round(locationScore * 100),
      dateScore: Math.round(dateScore * 100),
    },
  };
}

/**
 * Main Hybrid Matcher calculation engine (Option B: Node.js cosine similarity).
 *
 * Enforces:
 * - Current item ID exclusion
 * - Same-user exclusion (when both items define `user`)
 * - Strict category compatibility filtering BEFORE any image comparison
 * - Node.js max pairwise cosine similarity using stored normalized CLIP embeddings
 * - Zero HTTP calls to the Python vision service during matching
 *
 * @param {Object} newItem Target item
 * @param {Array<Object>} candidates Candidate items
 * @param {Object} [options]
 * @param {boolean} [options.includeMetrics=false] Return { results, metrics } when true
 * @returns {Promise<Array | { results: Array, metrics: Object }>}
 */
export async function computeHybridMatches(newItem, candidates = [], options = {}) {
  const { includeMetrics = false } = options;

  const emptyMetrics = {
    targetNormalizedCategory: resolveNormalizedCategory(newItem),
    totalOppositeTypeCandidates: Array.isArray(candidates) ? candidates.length : 0,
    filteredCandidates: 0,
    comparedImages: 0,
    candidateReductionPct: 0,
  };

  if (!candidates || candidates.length === 0) {
    return includeMetrics ? { results: [], metrics: emptyMetrics } : [];
  }

  const targetId = newItem._id ? newItem._id.toString() : null;
  const targetUserId = newItem.user ? newItem.user.toString() : null;
  const targetNormCat = resolveNormalizedCategory(newItem);
  const targetEmbeddings = extractNormalizedEmbeddings(newItem);

  // Strict filtering BEFORE image similarity comparison
  const compatibleCandidates = candidates.filter((candidate) => {
    if (!candidate) return false;
    if (targetId && candidate._id && candidate._id.toString() === targetId) return false;
    if (targetUserId && candidate.user && candidate.user.toString() === targetUserId) return false;
    if (candidate.status === "returned") return false;
    if (newItem.type && candidate.type && candidate.type === newItem.type) return false;

    const candNormCat = resolveNormalizedCategory(candidate);
    return areCategoriesCompatible(targetNormCat, candNormCat);
  });

  let comparedImages = 0;
  const results = [];

  for (const candidate of compatibleCandidates) {
    const candId = candidate._id ? candidate._id.toString() : "unknown";
    const candNormCat = resolveNormalizedCategory(candidate);

    const { comparisons, useVisionWeights, scores } = scoreCandidatePair(
      newItem,
      candidate,
      targetNormCat,
      candNormCat,
      targetEmbeddings
    );
    comparedImages += comparisons;

    console.log(
      `[HybridMatcher] 🔍 ${candId.slice(-6)} (${targetNormCat}↔${candNormCat}) | ` +
        `FINAL: ${scores.overallScore}% | ` +
        `Image Sim: ${scores.visionScore}%${useVisionWeights ? " (×0.60)" : " (N/A)"} | ` +
        `Text Sim: ${scores.textScore}%${useVisionWeights ? " (×0.40)" : " (×1.00)"} | ` +
        `[title=${scores.titleScore}% desc=${scores.descriptionScore}% cat=${scores.categoryScore}% loc=${scores.locationScore}% date=${scores.dateScore}%] | ` +
        `Mode: ${useVisionWeights ? "NODE-COSINE (60/40)" : "TEXT-ONLY"}`
    );

    results.push({
      candidate: sanitizeItemForResponse(candidate),
      scores,
    });
  }

  // Filter candidates with score >= 30%
  const filtered = results.filter((res) => res.scores.overallScore >= 30);

  // Sort descending by final hybrid score
  filtered.sort((a, b) => b.scores.overallScore - a.scores.overallScore);

  const totalInput = candidates.length;
  const reductionPct =
    totalInput > 0
      ? Math.round(((totalInput - compatibleCandidates.length) / totalInput) * 100)
      : 0;

  const metrics = {
    targetNormalizedCategory: targetNormCat,
    totalOppositeTypeCandidates: totalInput,
    filteredCandidates: compatibleCandidates.length,
    comparedImages,
    candidateReductionPct: reductionPct,
  };

  console.log(
    `[HybridMatcher] ✅ ${filtered.length}/${compatibleCandidates.length} matched (threshold >=30%) | ` +
      `Pre-filter: ${compatibleCandidates.length}/${totalInput} (${reductionPct}% reduced) | ` +
      `Compared images: ${comparedImages} | ` +
      `Top match: ${filtered.length > 0 ? filtered[0].scores.overallScore + "%" : "none"}`
  );

  return includeMetrics ? { results: filtered, metrics } : filtered;
}

/**
 * Invalidate all stored Match records referencing an item (both outgoing and incoming)
 * and flush memory cache for the item and every affected counterpart.
 */
export async function invalidateMatchesForItem(itemId) {
  if (!itemId) return;
  try {
    const idStr = itemId.toString();
    const existing = await Match.find({
      $or: [{ sourceItem: itemId }, { targetItem: itemId }],
    })
      .select("sourceItem targetItem")
      .lean();

    const affectedIds = new Set([idStr]);
    for (const m of existing) {
      if (m.sourceItem) affectedIds.add(m.sourceItem.toString());
      if (m.targetItem) affectedIds.add(m.targetItem.toString());
    }

    await Match.deleteMany({
      $or: [{ sourceItem: itemId }, { targetItem: itemId }],
    });

    for (const affectedId of affectedIds) {
      matchCache.delete(`matches_${affectedId}`);
    }
  } catch (error) {
    console.error("[HybridMatcher] Error invalidating matches for item:", error);
  }
}

/**
 * Compute, store in DB (removing stale records), invalidate affected caches,
 * and build notification list for an item.
 */
export async function computeAndStoreMatches(newItem) {
  try {
    const oppositeType = newItem.type === "lost" ? "found" : "lost";
    const targetNormCat = resolveNormalizedCategory(newItem);

    const baseFilter = {
      type: oppositeType,
      status: { $ne: "returned" },
      _id: { $ne: newItem._id },
      user: { $ne: newItem.user },
    };

    // Total opposite-type candidates before category pre-filtering
    const totalOppositeTypeCandidates = await Item.countDocuments(baseFilter);

    // MongoDB category pre-filtering with indexed normalizedCategory (+ legacy fallback)
    const categoryFilter = buildCategoryPreFilter(targetNormCat);
    const candidateItems = await Item.find({
      $and: [baseFilter, categoryFilter],
    })
      .select(
        "title description type category normalizedCategory images latitude longitude location dateLostOrFound status user createdAt +imageEmbeddings"
      )
      .lean();

    const { results: hybridResults, metrics } = await computeHybridMatches(
      newItem,
      candidateItems,
      { includeMetrics: true }
    );

    const overallMetrics = {
      ...metrics,
      totalOppositeTypeCandidates,
      candidateReductionPct:
        totalOppositeTypeCandidates > 0
          ? Math.round(
              ((totalOppositeTypeCandidates - metrics.filteredCandidates) /
                totalOppositeTypeCandidates) *
                100
            )
          : 0,
    };

    console.log(
      `[HybridMatcher] Metrics for "${newItem.title}" (${newItem.type}, cat=${targetNormCat}): ` +
        `totalOpposite=${overallMetrics.totalOppositeTypeCandidates}, ` +
        `filtered=${overallMetrics.filteredCandidates} (${overallMetrics.candidateReductionPct}% reduction), ` +
        `comparedImages=${overallMetrics.comparedImages}`
    );

    // Gather previously stored matches so we can clean stale records and invalidate caches
    const previousMatches = await Match.find({
      $or: [{ sourceItem: newItem._id }, { targetItem: newItem._id }],
    })
      .select("sourceItem targetItem")
      .lean();

    const validTargetIds = hybridResults.map((r) => r.candidate._id);
    const affectedCacheIds = new Set([newItem._id.toString()]);

    for (const prev of previousMatches) {
      if (prev.sourceItem) affectedCacheIds.add(prev.sourceItem.toString());
      if (prev.targetItem) affectedCacheIds.add(prev.targetItem.toString());
    }

    // Remove stale matches involving this item that no longer qualify
    if (validTargetIds.length > 0) {
      await Match.deleteMany({
        $or: [
          { sourceItem: newItem._id, targetItem: { $nin: validTargetIds } },
          { targetItem: newItem._id, sourceItem: { $nin: validTargetIds } },
        ],
      });
    } else {
      await Match.deleteMany({
        $or: [{ sourceItem: newItem._id }, { targetItem: newItem._id }],
      });
    }

    const matchesToReturn = [];
    const notificationsToReturn = [];
    const now = new Date();

    // Upsert valid Match records bidirectionally
    for (const res of hybridResults) {
      const { candidate, scores } = res;
      affectedCacheIds.add(candidate._id.toString());

      const scoreDoc = {
        overallScore: scores.overallScore,
        visionScore: scores.visionScore,
        textScore: scores.textScore,
        categoryScore: scores.categoryScore,
        locationScore: scores.locationScore,
        dateScore: scores.dateScore,
        createdAt: now,
      };

      await Match.findOneAndUpdate(
        { sourceItem: newItem._id, targetItem: candidate._id },
        { sourceItem: newItem._id, targetItem: candidate._id, ...scoreDoc },
        { upsert: true, new: true }
      );

      await Match.findOneAndUpdate(
        { sourceItem: candidate._id, targetItem: newItem._id },
        { sourceItem: candidate._id, targetItem: newItem._id, ...scoreDoc },
        { upsert: true, new: true }
      );

      matchesToReturn.push({
        item: sanitizeItemForResponse(candidate),
        similarity: scores.overallScore,
        scores,
      });

      // Notification threshold (Score >= 70%)
      if (scores.overallScore >= 70) {
        notificationsToReturn.push({
          receiver: candidate.user,
          item: newItem._id,
          similarity: scores.overallScore,
        });
      }
    }

    // Invalidate memory cache for this item and all affected counterparts
    for (const id of affectedCacheIds) {
      matchCache.delete(`matches_${id}`);
    }

    return {
      matches: matchesToReturn.slice(0, 10),
      notifications: notificationsToReturn,
      metrics: overallMetrics,
    };
  } catch (error) {
    console.error("[HybridMatcher] Error computing and storing matches:", error);
    return { matches: [], notifications: [], metrics: null };
  }
}
