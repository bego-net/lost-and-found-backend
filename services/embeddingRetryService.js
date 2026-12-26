import Item from "../models/Item.js";
import EmbeddingRetryJob from "../models/EmbeddingRetryJob.js";
import { generateEmbeddingForImage } from "./visionService.js";
import { computeAndStoreMatches } from "./hybridMatcher.js";

export const RETRY_BACKOFF_MS = [5000, 15000, 30000, 60000];
export const MAX_RETRY_ATTEMPTS = RETRY_BACKOFF_MS.length;

let activeTimer = null;
let isRecovering = false;

/**
 * Strip embedded credentials or query tokens from error messages before logging.
 */
export function sanitizeLogMessage(message = "") {
  return String(message || "")
    .replace(/([a-zA-Z]+:\/\/)[^@\s]+@/g, "$1***@")
    .slice(0, 300);
}

/**
 * Compute bounded exponential backoff delay in milliseconds for a 1-based attempt count.
 */
export function computeBackoffDelayMs(attemptNumber, schedule = RETRY_BACKOFF_MS) {
  const list = Array.isArray(schedule) && schedule.length > 0 ? schedule : RETRY_BACKOFF_MS;
  const idx = Math.min(Math.max((attemptNumber || 1) - 1, 0), list.length - 1);
  return list[idx];
}

function hasValidEmbeddingForUrl(item, imageUrl) {
  if (!item || !Array.isArray(item.imageEmbeddings)) return false;
  return item.imageEmbeddings.some(
    (entry) =>
      entry &&
      entry.imageUrl === imageUrl &&
      Array.isArray(entry.embedding) &&
      entry.embedding.length > 0
  );
}

/**
 * Enqueue failed image URLs for persistent retry without creating duplicate jobs.
 */
export async function enqueueFailedEmbeddings(itemId, failedImageUrls = [], options = {}) {
  if (!itemId || !Array.isArray(failedImageUrls) || failedImageUrls.length === 0) {
    return [];
  }

  const {
    JobModel = EmbeddingRetryJob,
    backoffSchedule = RETRY_BACKOFF_MS,
    nowFn = Date.now,
    lastError = "Vision service unavailable or timed out",
    scheduleTimer = true,
  } = options;

  const uniqueUrls = Array.from(
    new Set(failedImageUrls.filter((u) => typeof u === "string" && u.trim().length > 0))
  );
  if (uniqueUrls.length === 0) return [];

  const firstDelay = computeBackoffDelayMs(1, backoffSchedule);
  const nextRetryAt = new Date(nowFn() + firstDelay);
  const sanitizedError = sanitizeLogMessage(lastError);
  const results = [];

  for (const imageUrl of uniqueUrls) {
    const job = await JobModel.findOneAndUpdate(
      { item: itemId, imageUrl },
      {
        $set: {
          status: "pending",
          attempts: 0,
          maxAttempts: backoffSchedule.length,
          nextRetryAt,
          lastError: sanitizedError,
          completedAt: null,
        },
      },
      { upsert: true, new: true }
    );
    results.push(job);
    console.warn(
      `[EmbeddingRetry] Scheduled retry for item=${itemId} image=${sanitizeLogMessage(imageUrl)} ` +
        `in ${Math.round(firstDelay / 1000)}s (maxAttempts=${backoffSchedule.length})`
    );
  }

  if (scheduleTimer) {
    await scheduleNextRetryProcessing({ JobModel, nowFn });
  }

  return results;
}

/**
 * Cancel/remove pending retry jobs when an item or specific images are deleted or replaced.
 */
export async function cancelRetryJobsForItem(itemId, imageUrls = null, options = {}) {
  if (!itemId) return 0;
  const { JobModel = EmbeddingRetryJob } = options;

  const filter = {
    item: itemId,
    status: { $in: ["pending", "processing"] },
  };

  if (Array.isArray(imageUrls)) {
    if (imageUrls.length === 0) return 0;
    filter.imageUrl = { $in: imageUrls };
  }

  const res = await JobModel.updateMany(filter, {
    $set: {
      status: "cancelled",
      lastError: "Image replaced or item/image deleted",
    },
  });

  return res?.modifiedCount || 0;
}

/**
 * Process a single retry job safely.
 * Re-validates item existence, image membership, and existing embeddings before/after generation.
 */
export async function processRetryJob(job, deps = {}) {
  const {
    ItemModel = Item,
    JobModel = EmbeddingRetryJob,
    generateEmbeddingFn = generateEmbeddingForImage,
    computeMatchesFn = computeAndStoreMatches,
    backoffSchedule = RETRY_BACKOFF_MS,
    nowFn = Date.now,
  } = deps;

  if (!job || !job.item || !job.imageUrl) {
    return { status: "cancelled", reason: "invalid_job" };
  }

  const item = await ItemModel.findById(job.item).select("+imageEmbeddings").lean();
  if (!item) {
    await JobModel.updateOne(
      { _id: job._id },
      { $set: { status: "cancelled", lastError: "Item no longer exists" } }
    );
    return { status: "cancelled", reason: "item_missing" };
  }

  // Guard against replaced or deleted images
  if (!Array.isArray(item.images) || !item.images.includes(job.imageUrl)) {
    await JobModel.updateOne(
      { _id: job._id },
      { $set: { status: "cancelled", lastError: "Image was replaced or deleted" } }
    );
    return { status: "cancelled", reason: "image_removed" };
  }

  // Never regenerate an already-valid embedding
  if (hasValidEmbeddingForUrl(item, job.imageUrl)) {
    await JobModel.updateOne(
      { _id: job._id },
      { $set: { status: "completed", completedAt: new Date(nowFn()), lastError: "" } }
    );
    return { status: "completed", reason: "already_embedded" };
  }

  let generated = null;
  let genErrorMsg = "Vision service returned no embedding";
  try {
    generated = await generateEmbeddingFn(job.imageUrl);
  } catch (err) {
    genErrorMsg = sanitizeLogMessage(err?.message || genErrorMsg);
  }

  if (generated && Array.isArray(generated.embedding) && generated.embedding.length > 0) {
    // Re-check fresh item state after async network call in case image was replaced/deleted mid-flight
    const freshItem = await ItemModel.findById(job.item).select("+imageEmbeddings").lean();
    if (!freshItem || !Array.isArray(freshItem.images) || !freshItem.images.includes(job.imageUrl)) {
      await JobModel.updateOne(
        { _id: job._id },
        { $set: { status: "cancelled", lastError: "Image removed during retry" } }
      );
      return { status: "cancelled", reason: "image_removed_during_embed" };
    }

    const existingValid = (freshItem.imageEmbeddings || []).filter(
      (e) =>
        e &&
        e.imageUrl !== job.imageUrl &&
        freshItem.images.includes(e.imageUrl) &&
        Array.isArray(e.embedding) &&
        e.embedding.length > 0
    );

    const updatedEmbeddings = [...existingValid, generated];
    await ItemModel.updateOne(
      { _id: freshItem._id },
      { $set: { imageEmbeddings: updatedEmbeddings } }
    );

    await JobModel.updateOne(
      { _id: job._id },
      { $set: { status: "completed", completedAt: new Date(nowFn()), lastError: "" } }
    );

    console.log(
      `[EmbeddingRetry] Recovered embedding for item=${freshItem._id} image=${sanitizeLogMessage(job.imageUrl)}`
    );

    if (freshItem.status !== "returned" && typeof computeMatchesFn === "function") {
      try {
        await computeMatchesFn({ ...freshItem, imageEmbeddings: updatedEmbeddings });
      } catch (matchErr) {
        console.warn(
          `[EmbeddingRetry] Post-recovery matching failed for item=${freshItem._id}:`,
          sanitizeLogMessage(matchErr?.message)
        );
      }
    }

    return { status: "completed", reason: "embedded" };
  }

  // Handle failure with bounded exponential backoff
  const nextAttempts = (job.attempts || 0) + 1;
  const maxAttempts = job.maxAttempts || backoffSchedule.length;

  if (nextAttempts >= maxAttempts) {
    await JobModel.updateOne(
      { _id: job._id },
      {
        $set: {
          status: "failed",
          attempts: nextAttempts,
          lastError: sanitizeLogMessage(genErrorMsg),
        },
      }
    );
    console.error(
      `[EmbeddingRetry] Exhausted retries (${nextAttempts}/${maxAttempts}) for ` +
        `item=${job.item} image=${sanitizeLogMessage(job.imageUrl)}: ${sanitizeLogMessage(genErrorMsg)}`
    );
    return { status: "failed", attempts: nextAttempts };
  }

  const delayMs = computeBackoffDelayMs(nextAttempts, backoffSchedule);
  const nextRetryAt = new Date(nowFn() + delayMs);

  await JobModel.updateOne(
    { _id: job._id },
    {
      $set: {
        status: "pending",
        attempts: nextAttempts,
        nextRetryAt,
        lastError: sanitizeLogMessage(genErrorMsg),
      },
    }
  );

  console.warn(
    `[EmbeddingRetry] Attempt ${nextAttempts}/${maxAttempts} failed for ` +
      `item=${job.item} image=${sanitizeLogMessage(job.imageUrl)}; ` +
      `next retry in ${Math.round(delayMs / 1000)}s`
  );

  return { status: "pending", attempts: nextAttempts, delayMs };
}

/**
 * Recover pending jobs (including any interrupted "processing" jobs after a server restart)
 * and process all due jobs.
 */
export async function recoverPendingEmbeddingJobs(deps = {}) {
  const {
    JobModel = EmbeddingRetryJob,
    nowFn = Date.now,
    scheduleTimer = true,
  } = deps;

  if (isRecovering) {
    return { processed: 0, skipped: true };
  }

  isRecovering = true;
  let processed = 0;

  try {
    // Reset any jobs left in "processing" if the process restarted mid-flight
    await JobModel.updateMany(
      { status: "processing" },
      { $set: { status: "pending", nextRetryAt: new Date(nowFn()) } }
    );

    const dueJobs = await JobModel.find({
      status: "pending",
      nextRetryAt: { $lte: new Date(nowFn()) },
    })
      .sort({ nextRetryAt: 1 })
      .limit(20)
      .lean();

    if (dueJobs.length > 0) {
      console.log(`[EmbeddingRetry] Processing ${dueJobs.length} due embedding retry job(s)...`);
    }

    for (const job of dueJobs) {
      await JobModel.updateOne({ _id: job._id, status: "pending" }, { $set: { status: "processing" } });
      await processRetryJob(job, deps);
      processed++;
    }
  } finally {
    isRecovering = false;
  }

  if (scheduleTimer) {
    await scheduleNextRetryProcessing(deps);
  }

  return { processed, skipped: false };
}

/**
 * Schedule a single timer for the earliest upcoming pending retry job.
 */
export async function scheduleNextRetryProcessing(deps = {}) {
  const { JobModel = EmbeddingRetryJob, nowFn = Date.now } = deps;

  if (activeTimer) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }

  const nextJob = await JobModel.findOne({ status: "pending" })
    .sort({ nextRetryAt: 1 })
    .select("nextRetryAt")
    .lean();

  if (!nextJob || !nextJob.nextRetryAt) {
    return null;
  }

  const delayMs = Math.max(250, new Date(nextJob.nextRetryAt).getTime() - nowFn());
  activeTimer = setTimeout(() => {
    activeTimer = null;
    recoverPendingEmbeddingJobs(deps).catch((err) => {
      console.error("[EmbeddingRetry] Scheduled recovery error:", sanitizeLogMessage(err?.message));
    });
  }, delayMs);

  if (typeof activeTimer.unref === "function") {
    activeTimer.unref();
  }

  return delayMs;
}

export function startEmbeddingRetryRecovery() {
  recoverPendingEmbeddingJobs().catch((err) => {
    console.error("[EmbeddingRetry] Startup recovery error:", sanitizeLogMessage(err?.message));
  });
}
