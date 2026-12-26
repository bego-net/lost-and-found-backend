import fs from "fs";
import path from "path";
import fetch from "node-fetch";

/**
 * Read vision service configuration lazily from process.env so ESM import
 * hoisting never freezes default values before dotenv loads.
 */
export function getVisionConfig(env = process.env) {
  return {
    url: env.VISION_SERVICE_URL || "http://localhost:8000",
    timeout: parseInt(env.VISION_SERVICE_TIMEOUT || "25000", 10),
    rankingTimeout: parseInt(env.VISION_RANKING_TIMEOUT || "30000", 10),
    modelName: env.CLIP_MODEL_NAME || "openai/clip-vit-base-patch32",
    modelVersion: env.CLIP_MODEL_VERSION || "v1",
    apiSecret: (env.VISION_API_SECRET || "").trim(),
  };
}

/**
 * Resolve image path or URL into a File/Buffer/Stream payload.
 */
function resolveLocalPath(imagePath) {
  if (!imagePath) return null;
  const sanitized = imagePath.replace(/\\/g, "/");
  if (sanitized.startsWith("/")) {
    return path.join(process.cwd(), sanitized.replace(/^\/+/, ""));
  }
  return path.join(process.cwd(), sanitized);
}

/**
 * Generate a CLIP embedding for a single image by sending it to the Vision AI FastAPI service.
 * Handles both local disk files and remote Cloudinary URLs.
 * Gracefully returns null if the Vision Service is unavailable or errors out.
 *
 * @param {string} imagePathOrUrl
 * @returns {Promise<{ imageUrl: string, embedding: number[], modelName: string, modelVersion: string, createdAt: Date } | null>}
 */
export async function generateEmbeddingForImage(imagePathOrUrl) {
  if (!imagePathOrUrl || typeof imagePathOrUrl !== "string") {
    return null;
  }

  const visionConfig = getVisionConfig();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), visionConfig.timeout);

  try {
    const formData = new FormData();
    const isRemote = /^https?:\/\//i.test(imagePathOrUrl);

    if (isRemote) {
      // Remote image (e.g. Cloudinary) with shared AbortController timeout
      const imageRes = await fetch(imagePathOrUrl, { signal: controller.signal });
      if (!imageRes.ok) {
        throw new Error(`Failed to download remote image from ${imagePathOrUrl}: HTTP ${imageRes.status}`);
      }
      const arrayBuffer = await imageRes.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      const filename = path.basename(new URL(imagePathOrUrl).pathname) || "image.png";
      const blob = new Blob([buffer], { type: imageRes.headers.get("content-type") || "image/png" });
      formData.append("file", blob, filename);
    } else {
      // Local disk image
      const absolutePath = resolveLocalPath(imagePathOrUrl);
      if (!fs.existsSync(absolutePath)) {
        console.warn(`[VisionService] Local image file not found at: ${absolutePath}`);
        return null;
      }
      const fileBuffer = await fs.promises.readFile(absolutePath);
      const filename = path.basename(absolutePath);
      const blob = new Blob([fileBuffer], { type: "image/png" });
      formData.append("file", blob, filename);
    }

    const embedHeaders = visionConfig.apiSecret
      ? { "X-Vision-Secret": visionConfig.apiSecret }
      : {};

    const response = await fetch(`${visionConfig.url}/embed`, {
      method: "POST",
      headers: embedHeaders,
      body: formData,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Vision service HTTP ${response.status}: ${errorText}`);
    }

    const data = await response.json();

    if (!data || !Array.isArray(data.embedding)) {
      throw new Error("Invalid embedding response structure received from vision service");
    }

    return {
      imageUrl: imagePathOrUrl,
      embedding: data.embedding,
      modelName: data.model_name || visionConfig.modelName,
      modelVersion: data.model_version || visionConfig.modelVersion,
      createdAt: data.created_at ? new Date(data.created_at) : new Date(),
    };
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === "AbortError") {
      console.warn(`[VisionService] Timeout (${visionConfig.timeout}ms) requesting embedding for image: ${imagePathOrUrl}`);
    } else {
      console.warn(`[VisionService] Embedding generation skipped/failed for ${imagePathOrUrl}:`, error.message);
    }
    return null;
  }
}

/**
 * Batch process an array of image URLs/paths and return array of embedding objects.
 *
 * @param {string[]} imageUrls
 * @returns {Promise<Array<{ imageUrl: string, embedding: number[], modelName: string, modelVersion: string, createdAt: Date }>>}
 */
export async function processItemImages(imageUrls = []) {
  if (!Array.isArray(imageUrls) || imageUrls.length === 0) {
    return [];
  }

  const results = await Promise.all(
    imageUrls.map((url) => generateEmbeddingForImage(url))
  );

  return results.filter((res) => res !== null);
}

/**
 * Batch process image URLs and return both succeeded embeddings and failed URLs
 * so callers can persist retry jobs for only the images missing embeddings.
 *
 * @param {string[]} imageUrls
 * @returns {Promise<{ embeddings: Array, failedUrls: string[] }>}
 */
export async function processItemImagesWithFailures(imageUrls = []) {
  if (!Array.isArray(imageUrls) || imageUrls.length === 0) {
    return { embeddings: [], failedUrls: [] };
  }

  const results = await Promise.all(
    imageUrls.map(async (url) => ({
      url,
      embedding: await generateEmbeddingForImage(url),
    }))
  );

  const embeddings = [];
  const failedUrls = [];

  for (const r of results) {
    if (r.embedding) {
      embeddings.push(r.embedding);
    } else if (typeof r.url === "string" && r.url.trim().length > 0) {
      failedUrls.push(r.url);
    }
  }

  return { embeddings, failedUrls };
}

/**
 * @deprecated Option B uses Node.js cosine similarity inside hybridMatcher.js
 * using stored, normalized CLIP embeddings so candidate embeddings are never sent
 * to the Python vision service during normal searches. Kept only for legacy compatibility.
 *
 * @param {Array<number[]>} targetEmbeddings
 * @param {Array<{ id: string, embeddings: Array<number[]> }>} candidates
 * @returns {Promise<Map<string, number> | null>} Map of candidateId -> similarity score (0.0 to 1.0)
 */
export async function rankImageCandidates(targetEmbeddings = [], candidates = []) {
  // Filter out candidates with no embeddings before sending to vision service
  const validCandidates = candidates.filter((c) => c.embeddings && c.embeddings.length > 0);

  if (!targetEmbeddings.length || !validCandidates.length) {
    console.log(`[VisionService] Ranking skipped: ${targetEmbeddings.length} target embeddings, ${validCandidates.length}/${candidates.length} candidates with embeddings`);
    return new Map();
  }

  const visionConfig = getVisionConfig();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), visionConfig.rankingTimeout);

  try {
    console.log(`[VisionService] Ranking ${validCandidates.length} candidates (${candidates.length - validCandidates.length} skipped - no embeddings) against ${targetEmbeddings.length} target embeddings`);

    const payload = {
      target_embeddings: targetEmbeddings,
      candidates: validCandidates.map((c) => ({
        id: c.id.toString(),
        embeddings: c.embeddings,
      })),
    };

    const rankHeaders = {
      "Content-Type": "application/json",
      ...(visionConfig.apiSecret ? { "X-Vision-Secret": visionConfig.apiSecret } : {}),
    };

    const response = await fetch(`${visionConfig.url}/rank-candidates`, {
      method: "POST",
      headers: rankHeaders,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Vision ranking service HTTP ${response.status}: ${errText}`);
    }

    const data = await response.json();
    const scoreMap = new Map();

    if (data && Array.isArray(data.scores)) {
      for (const item of data.scores) {
        scoreMap.set(item.id, item.similarity);
      }
      console.log(`[VisionService] Ranking complete: ${data.scores.length} scores returned`);
    }

    return scoreMap;
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === "AbortError") {
      console.error(`[VisionService] Ranking TIMED OUT after ${visionConfig.rankingTimeout}ms with ${validCandidates.length} candidates`);
    } else {
      console.error("[VisionService] Vector ranking FAILED:", error.message);
    }
    return null;
  }
}
