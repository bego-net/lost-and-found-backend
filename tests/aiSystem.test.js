import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { matchCache } from "../services/cacheService.js";
import {
  computeHybridMatches,
  computeMaxCosineSimilarity,
  normalizeEmbedding,
  sanitizeItemForResponse,
} from "../services/hybridMatcher.js";
import {
  resolveNormalizedCategory,
  areCategoriesCompatible,
  getCompatibleCategories,
  buildCategoryPreFilter,
  CATEGORY_COMPATIBILITY,
} from "../utils/categoryCompatibility.js";
import { processItemImages, getVisionConfig } from "../services/visionService.js";
import {
  RETRY_BACKOFF_MS,
  computeBackoffDelayMs,
  sanitizeLogMessage,
  enqueueFailedEmbeddings,
  cancelRetryJobsForItem,
  processRetryJob,
  recoverPendingEmbeddingJobs,
} from "../services/embeddingRetryService.js";
import EmbeddingRetryJob from "../models/EmbeddingRetryJob.js";
import { getMongoDbName, getMongoConnectOptions, DEFAULT_MONGO_DB_NAME } from "../config/db.js";
import { isCloudinaryConfigured } from "../routes/itemRoutes.js";
import Item from "../models/Item.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Deterministic helper to create a unit-normalized synthetic CLIP-like vector.
 * Uses a base vector plus small orthogonal noise to simulate different camera angles.
 */
function makeVec(seedValues, noise = []) {
  const dim = 16;
  const arr = new Array(dim).fill(0);
  for (let i = 0; i < seedValues.length && i < dim; i++) arr[i] += seedValues[i];
  for (let i = 0; i < noise.length && i < dim; i++) arr[i] += noise[i];
  return normalizeEmbedding(arr);
}

const VEC_WALLET_A = makeVec([1.0, 0.8, 0.1, 0.0, 0.2]);
const VEC_WALLET_A_ANGLE2 = makeVec([0.96, 0.78, 0.15, 0.05, 0.18], [0, 0, 0, 0, 0, 0.08]); // ~0.99 cosine
const VEC_WALLET_OTHER = makeVec([0.2, 0.1, 0.9, 0.6, 0.0]);
const VEC_PHONE = makeVec([0.0, 0.1, 0.0, 1.0, 0.7]);
const VEC_CHARGER = makeVec([0.1, 0.0, 0.2, 0.1, 0.9, 0.8]);
const VEC_HEADSET = makeVec([0.1, 0.0, 0.2, 0.1, 0.9, 0.8]); // Identical vector to prove category filter blocks false match!
const VEC_GLASSES = makeVec([1.0, 0.8, 0.1, 0.0, 0.2]); // Identical to wallet to prove category filter blocks false match!
const VEC_KEYS = makeVec([0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.9]);
const VEC_LAPTOP = makeVec([0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.7]);
const VEC_DOC = makeVec([0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.8]);
const VEC_BAG = makeVec([0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.9]);

async function runTests() {
  console.log("=== Starting AI System, Category Compatibility & Matching Evaluation Tests ===");
  let passed = 0;
  let failed = 0;

  function assert(condition, message) {
    if (condition) {
      console.log(`✅ PASS: ${message}`);
      passed++;
    } else {
      console.error(`❌ FAIL: ${message}`);
      failed++;
    }
  }

  // ------------------------------------------------------------------
  // 1. Cache Tests
  // ------------------------------------------------------------------
  matchCache.set("test_key", { data: "sample_matches" }, 5000);
  const cachedVal = matchCache.get("test_key");
  assert(cachedVal && cachedVal.data === "sample_matches", "Memory cache set/get operates correctly");

  matchCache.delete("test_key");
  assert(matchCache.get("test_key") === null, "Memory cache deletion operates correctly");

  // ------------------------------------------------------------------
  // 1b. Database Name & Lazy Env Loading Tests
  // ------------------------------------------------------------------
  assert(DEFAULT_MONGO_DB_NAME === "lostfoundDB", "Default database name is lostfoundDB (never test)");
  assert(getMongoDbName({ MONGO_DB_NAME: "lostfoundDB" }) === "lostfoundDB", "getMongoDbName respects MONGO_DB_NAME");
  assert(getMongoDbName({ MONGO_DB_NAME: "  customDB  " }) === "customDB", "getMongoDbName trims whitespace");
  assert(getMongoDbName({ MONGO_DB_NAME: "" }) === "lostfoundDB", "getMongoDbName falls back to lostfoundDB when empty");
  assert(getMongoDbName({}) === "lostfoundDB", "getMongoDbName falls back to lostfoundDB when unset");

  const connectOpts = getMongoConnectOptions({ serverSelectionTimeoutMS: 5000 }, { MONGO_DB_NAME: "lostfoundDB" });
  assert(connectOpts.dbName === "lostfoundDB" && connectOpts.serverSelectionTimeoutMS === 5000, "getMongoConnectOptions sets explicit dbName while preserving options");

  // Lazy vision env reading (immune to ESM import hoisting)
  const vCfg = getVisionConfig({
    VISION_SERVICE_URL: "https://vision.example.com",
    VISION_SERVICE_TIMEOUT: "15000",
    VISION_API_SECRET: "secret-token",
    CLIP_MODEL_NAME: "openai/clip-vit-base-patch32",
    CLIP_MODEL_VERSION: "v2",
  });
  assert(
    vCfg.url === "https://vision.example.com" &&
      vCfg.timeout === 15000 &&
      vCfg.apiSecret === "secret-token" &&
      vCfg.modelVersion === "v2",
    "getVisionConfig reads env vars and VISION_API_SECRET lazily after module load"
  );
  assert(
    getVisionConfig({}).timeout === 25000,
    "getVisionConfig defaults timeout to 25000ms for Cloud Run cold starts"
  );

  // Lazy Cloudinary env check (immune to ESM import hoisting)
  assert(!isCloudinaryConfigured({}), "isCloudinaryConfigured returns false when vars missing");
  assert(
    isCloudinaryConfigured({
      CLOUDINARY_CLOUD_NAME: "demo",
      CLOUDINARY_API_KEY: "key",
      CLOUDINARY_API_SECRET: "secret",
    }),
    "isCloudinaryConfigured returns true lazily when all vars present"
  );

  // Verify entrypoints and scripts load dotenv/config as first import
  const backendRoot = path.resolve(__dirname, "..");
  for (const relPath of [
    "server.js",
    "scripts/auditCategories.js",
    "scripts/backfillNormalizedCategories.js",
    "scripts/backfillEmbeddings.js",
  ]) {
    const src = fs.readFileSync(path.join(backendRoot, relPath), "utf8");
    const firstImportMatch = src.match(/^\s*(?:\/\*[\s\S]*?\*\/\s*)*import\s+["']dotenv\/config["'];/);
    assert(Boolean(firstImportMatch), `${relPath} imports dotenv/config before all other modules`);
  }

  // ------------------------------------------------------------------
  // 2. Category Compatibility & Legacy Keyword Classification Tests
  // ------------------------------------------------------------------
  assert(areCategoriesCompatible("wallet", "wallet"), "Wallet ↔ wallet compatible");
  assert(areCategoriesCompatible("wallet", "purse"), "Wallet ↔ purse compatible");
  assert(areCategoriesCompatible("purse", "wallet"), "Purse ↔ wallet compatible");
  assert(areCategoriesCompatible("bags", "purse"), "Bags ↔ purse compatible");
  assert(areCategoriesCompatible("purse", "bags"), "Purse ↔ bags compatible (symmetric)");
  assert(areCategoriesCompatible("purse", "purse"), "Purse ↔ purse compatible");
  assert(!areCategoriesCompatible("wallet", "phone"), "Wallet ↔ phone NOT compatible");
  assert(!areCategoriesCompatible("wallet", "bags"), "Wallet ↔ bags NOT compatible");
  assert(!areCategoriesCompatible("bags", "wallet"), "Bags ↔ wallet NOT compatible");
  assert(!areCategoriesCompatible("wallet", "documents"), "Wallet ↔ documents NOT compatible");
  assert(!areCategoriesCompatible("charger", "headset"), "Charger ↔ headset NOT compatible");
  assert(!areCategoriesCompatible("glasses", "wallet"), "Glasses ↔ wallet NOT compatible");

  // Verify full matrix symmetry across every defined category pair
  const allDefinedCats = Object.keys(CATEGORY_COMPATIBILITY);
  let allSymmetric = true;
  for (const catA of allDefinedCats) {
    for (const catB of allDefinedCats) {
      if (areCategoriesCompatible(catA, catB) !== areCategoriesCompatible(catB, catA)) {
        allSymmetric = false;
        console.error(`  Asymmetry detected: ${catA} vs ${catB}`);
      }
    }
  }
  assert(allSymmetric, "Entire category compatibility matrix is symmetric");

  // Verify Mongoose candidate query projection includes imageEmbeddings despite select: false
  const candidateQuery = Item.find({}).select(
    "title description type category normalizedCategory images latitude longitude location dateLostOrFound status user createdAt +imageEmbeddings"
  );
  candidateQuery._applyPaths();
  assert(
    candidateQuery._fields && candidateQuery._fields.imageEmbeddings === 1,
    "Candidate query projection explicitly retrieves imageEmbeddings despite select: false"
  );

  // Verify default query does NOT include imageEmbeddings
  const defaultQuery = Item.find({});
  defaultQuery._applyPaths();
  assert(
    !defaultQuery._fields || defaultQuery._fields.imageEmbeddings !== 1,
    "Default Item query excludes imageEmbeddings"
  );

  assert(
    resolveNormalizedCategory({ category: "electronics", title: "iPhone 14 Pro" }) === "phone",
    "Legacy electronics 'iPhone 14 Pro' classifies as phone"
  );
  assert(
    resolveNormalizedCategory({ category: "electronics", title: "USB-C iPhone Charger" }) === "charger",
    "Legacy electronics 'USB-C iPhone Charger' classifies as charger (not phone)"
  );
  assert(
    resolveNormalizedCategory({ category: "electronics", title: "Sony Wireless Headset" }) === "headset",
    "Legacy electronics 'Sony Wireless Headset' classifies as headset"
  );
  assert(
    resolveNormalizedCategory({ category: "accessories", title: "Ray-Ban Sunglasses" }) === "glasses",
    "Legacy accessories 'Ray-Ban Sunglasses' classifies as glasses"
  );
  assert(
    resolveNormalizedCategory({ category: "other", title: "Black Laptop Bag" }) === "bags",
    "Legacy other 'Black Laptop Bag' classifies as bags (not laptop)"
  );
  assert(
    resolveNormalizedCategory({ category: "electronics", title: "Mystery black gadget" }) === "electronics",
    "Ambiguous legacy electronics stays unresolved electronics"
  );
  assert(
    !areCategoriesCompatible(
      resolveNormalizedCategory({ category: "electronics", title: "Apple Charger" }),
      resolveNormalizedCategory({ category: "electronics", title: "Sony Headset" })
    ),
    "Legacy electronics charger & headset do NOT match each other"
  );

  // Explicit canonical categories are authoritative (never overridden by title keywords)
  assert(
    resolveNormalizedCategory({ category: "headset", title: "i phone earpad" }) === "headset",
    "Explicit headset + 'i phone earpad' stays headset"
  );
  assert(
    resolveNormalizedCategory({ category: "headset", title: "samsung earpod" }) === "headset",
    "Explicit headset + 'samsung earpod' stays headset"
  );
  assert(
    resolveNormalizedCategory({ category: "phone", title: "iphone with airpods" }) === "phone",
    "Explicit phone + title mentioning headset stays phone"
  );
  assert(
    resolveNormalizedCategory({ category: "charger", title: "iphone charger" }) === "charger",
    "Explicit charger + 'iphone charger' stays charger"
  );
  assert(
    resolveNormalizedCategory({ category: "jewelry", title: "Wallet" }) === "jewelry",
    "Explicit canonical jewelry is authoritative over title keywords"
  );
  assert(
    resolveNormalizedCategory({ category: "bags", title: "laptop bag with key" }) === "bags",
    "Explicit canonical bags is authoritative over title keywords"
  );

  // Broad/legacy category keyword classification tests (including earbud synonyms & other materials)
  assert(
    resolveNormalizedCategory({ category: "electronics", title: "black earpode" }) === "headset",
    "Broad electronics + 'black earpode' classifies as headset"
  );
  assert(
    resolveNormalizedCategory({ category: "other", title: "earpods" }) === "headset",
    "Broad other + 'earpods' classifies as headset"
  );
  assert(
    resolveNormalizedCategory({ category: "other", title: "i phone earpad" }) === "headset",
    "Broad other + 'i phone earpad' classifies as headset before phone"
  );
  assert(
    resolveNormalizedCategory({ category: "other", title: "earpads" }) === "headset",
    "Broad other + 'earpads' classifies as headset"
  );
  assert(
    resolveNormalizedCategory({ category: "accessories", title: "Wallet" }) === "wallet",
    "Broad accessories + 'Wallet' classifies as wallet"
  );
  assert(
    resolveNormalizedCategory({ category: "accessories", title: "Glass" }) === "glasses",
    "Broad accessories + 'Glass' classifies as glasses"
  );
  assert(
    resolveNormalizedCategory({ category: "other", title: "ring" }) === "jewelry",
    "Broad other + 'ring' classifies as jewelry"
  );
  assert(
    resolveNormalizedCategory({ category: "other", title: "key" }) === "keys",
    "Broad other + 'key' classifies as keys"
  );
  assert(
    resolveNormalizedCategory({ category: "other", title: "eye glass" }) === "glasses",
    "Broad other + 'eye glass' classifies as glasses"
  );
  assert(
    resolveNormalizedCategory({ category: "other", title: "eye glasses" }) === "glasses",
    "Broad other + 'eye glasses' classifies as glasses"
  );
  assert(
    resolveNormalizedCategory({ category: "electronics", title: "wire" }) === "charger",
    "Broad electronics + 'wire' classifies as charger"
  );
  assert(
    resolveNormalizedCategory({ category: "accessories", title: "bracelets" }) === "jewelry",
    "Broad accessories + 'bracelets' classifies as jewelry"
  );
  assert(
    resolveNormalizedCategory({ category: "other", title: "drinking glass" }) === "other",
    "Ambiguous 'drinking glass' is NOT misclassified as eyeglasses"
  );
  assert(
    areCategoriesCompatible("keys", "keys") && !areCategoriesCompatible("keys", "bags"),
    "Canonical category 'keys' is supported and matches only keys"
  );
  assert(
    resolveNormalizedCategory({
      category: "wallet",
      title: "Black leather item",
      description: "Found near my phone and bag",
    }) === "wallet",
    "Weak description keywords do NOT override a reliable granular category"
  );

  // Verify MongoDB pre-filter builder structure
  const preFilter = buildCategoryPreFilter("wallet");
  assert(
    Array.isArray(preFilter.$or) &&
      preFilter.$or[0].normalizedCategory.$in.includes("wallet") &&
      preFilter.$or[0].normalizedCategory.$in.includes("purse"),
    "MongoDB pre-filter includes wallet and purse on normalizedCategory"
  );

  // ------------------------------------------------------------------
  // 3. Schema Security & Normalization Hook Tests (no DB required)
  // ------------------------------------------------------------------
  const schemaPath = Item.schema.path("imageEmbeddings");
  assert(schemaPath && schemaPath.options.select === false, "Item schema sets select: false on imageEmbeddings");

  const doc = new Item({
    title: "Black Leather Wallet",
    description: "Lost near library",
    type: "lost",
    category: "other",
    location: "Main Library",
    user: "507f1f77bcf86cd799439011",
    imageEmbeddings: [{ imageUrl: "/uploads/test.png", embedding: VEC_WALLET_A }],
  });
  // Trigger pre-save transform manually without DB
  assert(doc.category === "other", "Original category field is preserved");
  const jsonDoc = doc.toJSON();
  assert(!("imageEmbeddings" in jsonDoc), "toJSON transform strips imageEmbeddings");
  assert(!("imageEmbeddings" in sanitizeItemForResponse({ _id: "1", imageEmbeddings: [1, 2] })), "sanitizeItemForResponse strips imageEmbeddings");

  // ------------------------------------------------------------------
  // 4. Node.js Cosine Similarity & Multi-Image Max Pairwise Tests
  // ------------------------------------------------------------------
  const multiSim = computeMaxCosineSimilarity(
    [VEC_WALLET_OTHER, VEC_WALLET_A],
    [VEC_PHONE, VEC_WALLET_A_ANGLE2]
  );
  assert(multiSim.hasValidComparison && multiSim.comparisons === 4, "Multi-image computes all 4 pairwise comparisons");
  assert(multiSim.similarity > 0.97, `Max pairwise cosine captures best angle (${(multiSim.similarity * 100).toFixed(1)}%)`);

  // ------------------------------------------------------------------
  // 5. Required Matching Scenario Tests
  // ------------------------------------------------------------------
  const now = new Date();
  const baseUserA = "user_a";
  const baseUserB = "user_b";

  // 5a. Wallet vs Wallet (different camera angles + multiple images)
  const lostWallet = {
    _id: "lost_wallet_1",
    user: baseUserA,
    title: "Black Leather Wallet",
    description: "Bifold leather wallet lost near library",
    category: "wallet",
    type: "lost",
    location: "Main Library",
    dateLostOrFound: now,
    imageEmbeddings: [
      { imageUrl: "w1_front.jpg", embedding: VEC_WALLET_A },
      { imageUrl: "w1_side.jpg", embedding: VEC_WALLET_OTHER },
    ],
  };

  const foundWalletSameAngle2 = {
    _id: "found_wallet_1",
    user: baseUserB,
    title: "Found Black Wallet",
    description: "Leather wallet found on desk at library",
    category: "wallet",
    type: "found",
    location: "Main Library",
    dateLostOrFound: now,
    imageEmbeddings: [
      { imageUrl: "fw_1.jpg", embedding: VEC_WALLET_A_ANGLE2 },
    ],
  };

  const foundWalletDiff = {
    _id: "found_wallet_2",
    user: baseUserB,
    title: "Brown Canvas Wallet",
    description: "Found near park bench",
    category: "wallet",
    type: "found",
    location: "City Park",
    dateLostOrFound: new Date(now.getTime() - 10 * 86400000),
    imageEmbeddings: [{ imageUrl: "fw_2.jpg", embedding: VEC_WALLET_OTHER }],
  };

  const foundPhoneSameEmb = {
    _id: "found_phone_1",
    user: baseUserB,
    title: "Black iPhone",
    description: "Smartphone found near library",
    category: "phone",
    type: "found",
    location: "Main Library",
    dateLostOrFound: now,
    imageEmbeddings: [{ imageUrl: "fp_1.jpg", embedding: VEC_WALLET_A }],
  };

  const foundGlassesSameEmb = {
    _id: "found_glasses_1",
    user: baseUserB,
    title: "Reading Glasses",
    description: "Black frames near library",
    category: "glasses",
    type: "found",
    location: "Main Library",
    dateLostOrFound: now,
    imageEmbeddings: [{ imageUrl: "fg_1.jpg", embedding: VEC_GLASSES }],
  };

  const foundSameUserWallet = {
    _id: "found_wallet_same_user",
    user: baseUserA, // SAME USER!
    title: "Black Leather Wallet",
    description: "Same user post",
    category: "wallet",
    type: "found",
    location: "Main Library",
    dateLostOrFound: now,
    imageEmbeddings: [{ imageUrl: "fw_su.jpg", embedding: VEC_WALLET_A }],
  };

  const walletRun = await computeHybridMatches(
    lostWallet,
    [foundWalletDiff, foundPhoneSameEmb, foundGlassesSameEmb, foundSameUserWallet, foundWalletSameAngle2, lostWallet],
    { includeMetrics: true }
  );

  assert(walletRun.results.length > 0 && walletRun.results[0].candidate._id === "found_wallet_1", "Wallet vs wallet (different angle) ranks #1");
  assert(walletRun.results.every((r) => r.candidate._id !== "found_phone_1"), "Wallet vs phone strictly excluded");
  assert(walletRun.results.every((r) => r.candidate._id !== "found_glasses_1"), "Glasses vs wallet strictly excluded");
  assert(walletRun.results.every((r) => r.candidate._id !== "found_wallet_same_user"), "Same-user item strictly excluded");
  assert(walletRun.results.every((r) => r.candidate._id !== "lost_wallet_1"), "Self item ID strictly excluded");
  assert(walletRun.results.every((r) => !("imageEmbeddings" in r.candidate)), "Returned match candidates strip imageEmbeddings");
  assert(walletRun.metrics.comparedImages === 4, `Accurate comparedImages count (${walletRun.metrics.comparedImages} == 4)`);
  assert(walletRun.metrics.filteredCandidates === 2, `Pre-filter kept only 2 compatible wallets (${walletRun.metrics.filteredCandidates})`);
  assert(walletRun.results[0].scores.visionScore >= 97, `Different-angle vision score high (${walletRun.results[0].scores.visionScore}%)`);

  // 5b. Charger vs Headset (even with legacy electronics category & identical vectors)
  const lostCharger = {
    _id: "lost_charger_1",
    user: baseUserA,
    title: "USB-C Laptop Charger",
    description: "White power adapter",
    category: "electronics",
    type: "lost",
    location: "Library",
    dateLostOrFound: now,
    imageEmbeddings: [{ imageUrl: "c.jpg", embedding: VEC_CHARGER }],
  };
  const foundHeadset = {
    _id: "found_headset_1",
    user: baseUserB,
    title: "Sony Bluetooth Headset",
    description: "White wireless headphones",
    category: "electronics",
    type: "found",
    location: "Library",
    dateLostOrFound: now,
    imageEmbeddings: [{ imageUrl: "h.jpg", embedding: VEC_HEADSET }],
  };
  const chargerVsHeadset = await computeHybridMatches(lostCharger, [foundHeadset], { includeMetrics: true });
  assert(chargerVsHeadset.results.length === 0 && chargerVsHeadset.metrics.comparedImages === 0, "Charger vs headset (legacy electronics) produces 0 matches and 0 image comparisons");

  // 5c. Found-to-lost matching direction
  const foundToLost = await computeHybridMatches(foundWalletSameAngle2, [lostWallet, foundPhoneSameEmb], { includeMetrics: true });
  assert(foundToLost.results.length === 1 && foundToLost.results[0].candidate._id === "lost_wallet_1", "Found-to-lost direction matches accurately");

  // 5d. Items without embeddings (text-only fallback)
  const targetNoEmb = {
    _id: "target_123",
    user: baseUserA,
    title: "Black Leather iPhone 14 Pro",
    description: "Lost a black iPhone with leather case near library",
    category: "Electronics",
    location: "Main Library",
    type: "lost",
    dateLostOrFound: now,
  };
  const textCandidates = [
    {
      _id: "cand_1",
      user: baseUserB,
      title: "Found Black iPhone 14",
      description: "iPhone with black leather case found on table",
      category: "Electronics",
      location: "Main Library 2nd Floor",
      type: "found",
      dateLostOrFound: now,
    },
    {
      _id: "cand_2",
      user: baseUserB,
      title: "Blue Water Bottle",
      description: "Hydro flask left at gym",
      category: "Personal Items",
      location: "Sports Complex",
      type: "found",
      dateLostOrFound: now,
    },
  ];
  const fallbackResults = await computeHybridMatches(targetNoEmb, textCandidates);
  assert(fallbackResults.length === 1 && fallbackResults[0].candidate._id === "cand_1", "Items without embeddings fall back cleanly to text matching");
  assert(fallbackResults[0].scores.visionScore === 0, "Text-only fallback reports 0% visionScore");

  // 5e. Vision service unavailable graceful degradation
  const prevUrl = process.env.VISION_SERVICE_URL;
  process.env.VISION_SERVICE_URL = "http://127.0.0.1:59999"; // unreachable
  const embAttempt = await processItemImages(["/nonexistent-test-image.png"]);
  process.env.VISION_SERVICE_URL = prevUrl;
  assert(Array.isArray(embAttempt) && embAttempt.length === 0, "Embedding generation gracefully returns [] when vision service unavailable");

  // Confirm matching still succeeds with stored embeddings without calling vision service
  const offlineMatch = await computeHybridMatches(lostWallet, [foundWalletSameAngle2]);
  assert(offlineMatch.length === 1 && offlineMatch[0].scores.visionScore >= 97, "Node.js cosine matching works even when vision service is offline");

  // ------------------------------------------------------------------
  // 6. Matching Evaluation Benchmark (Candidate Reduction, P@1, P@3, FMR)
  // ------------------------------------------------------------------
  const catalog = [
    { _id: "f_wallet_1", user: "u2", type: "found", category: "wallet", title: "Black Leather Wallet", description: "Bifold wallet", location: "Library", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "fw1.jpg", embedding: VEC_WALLET_A_ANGLE2 }] },
    { _id: "f_wallet_2", user: "u3", type: "found", category: "purse", title: "Small Brown Purse", description: "Coin purse", location: "Cafe", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "fw2.jpg", embedding: VEC_WALLET_OTHER }] },
    { _id: "f_phone_1", user: "u4", type: "found", category: "electronics", title: "iPhone 14 Pro", description: "Black smartphone", location: "Library", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "fp1.jpg", embedding: VEC_PHONE }] },
    { _id: "f_charger_1", user: "u5", type: "found", category: "electronics", title: "USB-C Charger", description: "White adapter", location: "Lab", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "fc1.jpg", embedding: VEC_CHARGER }] },
    { _id: "f_headset_1", user: "u6", type: "found", category: "electronics", title: "Sony Headset", description: "Wireless headphones", location: "Lab", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "fh1.jpg", embedding: VEC_HEADSET }] },
    { _id: "f_glasses_1", user: "u7", type: "found", category: "glasses", title: "Black Glasses", description: "Eyeglasses", location: "Library", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "fg1.jpg", embedding: VEC_GLASSES }] },
    { _id: "f_keys_1", user: "u8", type: "found", category: "keys", title: "Car Keys", description: "Honda key fob", location: "Parking", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "fk1.jpg", embedding: VEC_KEYS }] },
    { _id: "f_laptop_1", user: "u9", type: "found", category: "laptop", title: "MacBook Pro", description: "Silver laptop", location: "Hall", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "fl1.jpg", embedding: VEC_LAPTOP }] },
    { _id: "f_doc_1", user: "u10", type: "found", category: "documents", title: "Blue Passport", description: "Travel document", location: "Office", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "fd1.jpg", embedding: VEC_DOC }] },
    { _id: "f_bag_1", user: "u11", type: "found", category: "bags", title: "Black Backpack", description: "School bag", location: "Bus", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "fb1.jpg", embedding: VEC_BAG }] },
  ];

  const queries = [
    { item: lostWallet, expectedId: "f_wallet_1" },
    { item: { _id: "q_phone", user: "u1", type: "lost", category: "phone", title: "Lost iPhone 14", description: "Black phone", location: "Library", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "qp.jpg", embedding: VEC_PHONE }] }, expectedId: "f_phone_1" },
    { item: { _id: "q_charger", user: "u1", type: "lost", category: "charger", title: "Lost USB-C Charger", description: "White charger", location: "Lab", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "qc.jpg", embedding: VEC_CHARGER }] }, expectedId: "f_charger_1" },
    { item: { _id: "q_headset", user: "u1", type: "lost", category: "headset", title: "Lost Sony Headset", description: "Wireless headset", location: "Lab", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "qh.jpg", embedding: VEC_HEADSET }] }, expectedId: "f_headset_1" },
    { item: { _id: "q_glasses", user: "u1", type: "lost", category: "glasses", title: "Lost Glasses", description: "Black eyeglasses", location: "Library", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "qg.jpg", embedding: VEC_GLASSES }] }, expectedId: "f_glasses_1" },
    { item: { _id: "q_keys", user: "u1", type: "lost", category: "keys", title: "Lost Honda Keys", description: "Key fob", location: "Parking", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "qk.jpg", embedding: VEC_KEYS }] }, expectedId: "f_keys_1" },
    { item: { _id: "q_laptop", user: "u1", type: "lost", category: "laptop", title: "Lost MacBook Pro", description: "Silver laptop", location: "Hall", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "ql.jpg", embedding: VEC_LAPTOP }] }, expectedId: "f_laptop_1" },
    { item: { _id: "q_doc", user: "u1", type: "lost", category: "documents", title: "Lost Passport", description: "Blue document", location: "Office", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "qd.jpg", embedding: VEC_DOC }] }, expectedId: "f_doc_1" },
    { item: { _id: "q_bag", user: "u1", type: "lost", category: "bags", title: "Lost Backpack", description: "Black bag", location: "Bus", dateLostOrFound: now, imageEmbeddings: [{ imageUrl: "qb.jpg", embedding: VEC_BAG }] }, expectedId: "f_bag_1" },
  ];

  let hitsAt1 = 0;
  let hitsAt3 = 0;
  let totalReturned = 0;
  let falseMatches = 0;
  let sumReduction = 0;
  let sumCompared = 0;

  for (const q of queries) {
    const qCat = resolveNormalizedCategory(q.item);
    const { results, metrics } = await computeHybridMatches(q.item, catalog, { includeMetrics: true });
    if (results.length > 0 && results[0].candidate._id === q.expectedId) hitsAt1++;
    if (results.slice(0, 3).some((r) => r.candidate._id === q.expectedId)) hitsAt3++;
    for (const r of results) {
      totalReturned++;
      const rCat = resolveNormalizedCategory(r.candidate);
      if (!areCategoriesCompatible(qCat, rCat)) falseMatches++;
    }
    sumReduction += metrics.candidateReductionPct;
    sumCompared += metrics.comparedImages;
  }

  const precisionAt1 = Math.round((hitsAt1 / queries.length) * 100);
  const precisionAt3 = Math.round((hitsAt3 / queries.length) * 100);
  const falseMatchRate = totalReturned > 0 ? Math.round((falseMatches / totalReturned) * 100) : 0;
  const avgReduction = Math.round(sumReduction / queries.length);

  console.log("\n=== Matching Evaluation Metrics (Synthetic Benchmark) ===");
  console.log(`Queries evaluated:       ${queries.length}`);
  console.log(`Avg candidate reduction: ${avgReduction}%`);
  console.log(`Total images compared:   ${sumCompared}`);
  console.log(`Precision@1:             ${precisionAt1}% (${hitsAt1}/${queries.length})`);
  console.log(`Precision@3:             ${precisionAt3}% (${hitsAt3}/${queries.length})`);
  console.log(`False-match rate:        ${falseMatchRate}% (${falseMatches}/${totalReturned})`);

  assert(precisionAt1 === 100, `Precision@1 is 100% (got ${precisionAt1}%)`);
  assert(precisionAt3 === 100, `Precision@3 is 100% (got ${precisionAt3}%)`);
  assert(falseMatchRate === 0, `False-match rate is 0% (got ${falseMatchRate}%)`);
  assert(avgReduction >= 80, `Average candidate reduction >= 80% (got ${avgReduction}%)`);

  // ------------------------------------------------------------------
  // 7. Persistent Embedding Retry & Recovery Tests (in-memory stores)
  // ------------------------------------------------------------------
  assert(
    JSON.stringify(RETRY_BACKOFF_MS) === JSON.stringify([5000, 15000, 30000, 60000]),
    "Bounded exponential backoff schedule is [5s, 15s, 30s, 60s]"
  );
  assert(
    computeBackoffDelayMs(1) === 5000 &&
      computeBackoffDelayMs(2) === 15000 &&
      computeBackoffDelayMs(3) === 30000 &&
      computeBackoffDelayMs(4) === 60000 &&
      computeBackoffDelayMs(10) === 60000,
    "computeBackoffDelayMs clamps to bounded schedule"
  );
  assert(
    sanitizeLogMessage("https://user:secretpass@api.example.com/embed") ===
      "https://***@api.example.com/embed",
    "sanitizeLogMessage strips embedded URL credentials"
  );

  // Verify unique compound index { item: 1, imageUrl: 1 } on EmbeddingRetryJob schema
  const retryIndexes = EmbeddingRetryJob.schema.indexes();
  const hasUniqueItemUrlIndex = retryIndexes.some(
    ([fields, opts]) => fields.item === 1 && fields.imageUrl === 1 && opts?.unique === true
  );
  assert(hasUniqueItemUrlIndex, "EmbeddingRetryJob schema enforces unique { item, imageUrl } index");

  // Helper: minimal in-memory mock for ItemModel & JobModel
  function createMockStores(initialItems = [], initialJobs = []) {
    const itemsMap = new Map(initialItems.map((it) => [it._id.toString(), structuredClone(it)]));
    const jobsList = initialJobs.map((j) => structuredClone(j));
    let jobSeq = 1;

    const ItemModel = {
      findById(id) {
        const key = id.toString();
        const doc = itemsMap.get(key) || null;
        return {
          select() {
            return {
              lean: async () => (doc ? structuredClone(doc) : null),
            };
          },
        };
      },
      async updateOne(filter, update) {
        const key = filter._id.toString();
        const doc = itemsMap.get(key);
        if (!doc) return { modifiedCount: 0 };
        if (update.$set) Object.assign(doc, structuredClone(update.$set));
        return { modifiedCount: 1 };
      },
    };

    const matchesFilter = (job, filter = {}) => {
      for (const [k, v] of Object.entries(filter)) {
        if (k === "imageUrl" && v && typeof v === "object" && Array.isArray(v.$in)) {
          if (!v.$in.includes(job.imageUrl)) return false;
        } else if (k === "status" && v && typeof v === "object" && Array.isArray(v.$in)) {
          if (!v.$in.includes(job.status)) return false;
        } else if (k === "nextRetryAt" && v && typeof v === "object" && v.$lte) {
          if (new Date(job.nextRetryAt).getTime() > new Date(v.$lte).getTime()) return false;
        } else if (job[k]?.toString() !== v?.toString()) {
          return false;
        }
      }
      return true;
    };

    const JobModel = {
      _jobs: jobsList,
      async findOneAndUpdate(filter, update, opts = {}) {
        let existing = jobsList.find((j) => matchesFilter(j, filter));
        if (!existing && opts.upsert) {
          existing = {
            _id: `job_${jobSeq++}`,
            item: filter.item,
            imageUrl: filter.imageUrl,
            ...(update.$set || {}),
          };
          jobsList.push(existing);
        } else if (existing && update.$set) {
          Object.assign(existing, structuredClone(update.$set));
        }
        return existing ? structuredClone(existing) : null;
      },
      async updateOne(filter, update) {
        const existing = jobsList.find((j) => matchesFilter(j, filter));
        if (!existing) return { modifiedCount: 0 };
        if (update.$set) Object.assign(existing, structuredClone(update.$set));
        return { modifiedCount: 1 };
      },
      async updateMany(filter, update) {
        let count = 0;
        for (const j of jobsList) {
          if (matchesFilter(j, filter)) {
            if (update.$set) Object.assign(j, structuredClone(update.$set));
            count++;
          }
        }
        return { modifiedCount: count };
      },
      find(filter) {
        const matched = jobsList.filter((j) => matchesFilter(j, filter));
        return {
          sort() {
            return {
              limit() {
                return { lean: async () => matched.map((j) => structuredClone(j)) };
              },
            };
          },
        };
      },
      findOne(filter) {
        const matched = jobsList
          .filter((j) => matchesFilter(j, filter))
          .sort((a, b) => new Date(a.nextRetryAt) - new Date(b.nextRetryAt));
        return {
          sort() {
            return {
              select() {
                return { lean: async () => (matched[0] ? structuredClone(matched[0]) : null) };
              },
            };
          },
        };
      },
    };

    return { itemsMap, jobsList, ItemModel, JobModel };
  }

  // 7a. Duplicate job prevention
  {
    const { JobModel, jobsList } = createMockStores();
    await enqueueFailedEmbeddings("item_dup", ["https://img/a.jpg", "https://img/a.jpg"], {
      JobModel,
      scheduleTimer: false,
    });
    await enqueueFailedEmbeddings("item_dup", ["https://img/a.jpg"], {
      JobModel,
      scheduleTimer: false,
    });
    assert(jobsList.length === 1, "Duplicate retry jobs for the same item/image are prevented");
  }

  // 7b. Retry success + preserving existing valid embeddings (multi-image)
  {
    const existingEmb = { imageUrl: "https://img/1.jpg", embedding: VEC_WALLET_A };
    const { itemsMap, jobsList, ItemModel, JobModel } = createMockStores([
      {
        _id: "item_multi",
        status: "open",
        images: ["https://img/1.jpg", "https://img/2.jpg"],
        imageEmbeddings: [existingEmb],
      },
    ]);

    await enqueueFailedEmbeddings("item_multi", ["https://img/2.jpg"], {
      JobModel,
      scheduleTimer: false,
    });

    let matchTriggered = false;
    const res = await processRetryJob(jobsList[0], {
      ItemModel,
      JobModel,
      generateEmbeddingFn: async (url) => ({
        imageUrl: url,
        embedding: VEC_WALLET_A_ANGLE2,
        modelName: "openai/clip-vit-base-patch32",
        modelVersion: "v1",
        createdAt: new Date(),
      }),
      computeMatchesFn: async () => {
        matchTriggered = true;
      },
    });

    const saved = itemsMap.get("item_multi");
    assert(
      res.status === "completed" &&
        res.reason === "embedded" &&
        jobsList[0].status === "completed" &&
        saved.imageEmbeddings.length === 2 &&
        saved.imageEmbeddings[0].imageUrl === "https://img/1.jpg" &&
        saved.imageEmbeddings[1].imageUrl === "https://img/2.jpg" &&
        matchTriggered,
      "Retry success recovers missing embedding, preserves existing embedding, and triggers matching"
    );
  }

  // 7c. Never regenerate valid existing embedding if already present
  {
    let embedCalls = 0;
    const { jobsList, ItemModel, JobModel } = createMockStores(
      [
        {
          _id: "item_existing",
          status: "open",
          images: ["https://img/1.jpg"],
          imageEmbeddings: [{ imageUrl: "https://img/1.jpg", embedding: VEC_WALLET_A }],
        },
      ],
      [
        {
          _id: "job_existing",
          item: "item_existing",
          imageUrl: "https://img/1.jpg",
          status: "pending",
          attempts: 0,
          maxAttempts: 4,
          nextRetryAt: new Date(0),
        },
      ]
    );
    const res = await processRetryJob(jobsList[0], {
      ItemModel,
      JobModel,
      generateEmbeddingFn: async () => {
        embedCalls++;
        return null;
      },
    });
    assert(
      res.status === "completed" && res.reason === "already_embedded" && embedCalls === 0,
      "Retry skips and completes without regenerating valid existing embeddings"
    );
  }

  // 7d. Exhausted retries mark job failed after maxAttempts
  {
    const { jobsList, ItemModel, JobModel } = createMockStores([
      {
        _id: "item_fail",
        status: "open",
        images: ["https://img/fail.jpg"],
        imageEmbeddings: [],
      },
    ]);
    await enqueueFailedEmbeddings("item_fail", ["https://img/fail.jpg"], {
      JobModel,
      backoffSchedule: [100, 200],
      scheduleTimer: false,
    });

    const r1 = await processRetryJob(jobsList[0], {
      ItemModel,
      JobModel,
      generateEmbeddingFn: async () => null,
      backoffSchedule: [100, 200],
    });
    const r2 = await processRetryJob(jobsList[0], {
      ItemModel,
      JobModel,
      generateEmbeddingFn: async () => null,
      backoffSchedule: [100, 200],
    });
    assert(
      r1.status === "pending" &&
        r1.attempts === 1 &&
        r2.status === "failed" &&
        r2.attempts === 2 &&
        jobsList[0].status === "failed",
      "Exhausted retries transition job from pending -> failed after maxAttempts"
    );
  }

  // 7e. Backend restart recovery (resets interrupted 'processing' jobs and runs due jobs)
  {
    const nowMs = Date.now();
    const { itemsMap, jobsList, ItemModel, JobModel } = createMockStores(
      [
        {
          _id: "item_restart",
          status: "open",
          images: ["https://img/restart.jpg"],
          imageEmbeddings: [],
        },
      ],
      [
        {
          _id: "job_restart",
          item: "item_restart",
          imageUrl: "https://img/restart.jpg",
          status: "processing", // interrupted mid-flight by Render restart
          attempts: 1,
          maxAttempts: 4,
          nextRetryAt: new Date(nowMs - 5000),
        },
      ]
    );

    const rec = await recoverPendingEmbeddingJobs({
      ItemModel,
      JobModel,
      generateEmbeddingFn: async (url) => ({
        imageUrl: url,
        embedding: VEC_WALLET_A,
        modelName: "openai/clip-vit-base-patch32",
        modelVersion: "v1",
        createdAt: new Date(),
      }),
      computeMatchesFn: async () => {},
      scheduleTimer: false,
      nowFn: () => nowMs,
    });

    assert(
      rec.processed === 1 &&
        jobsList[0].status === "completed" &&
        itemsMap.get("item_restart").imageEmbeddings.length === 1,
      "Backend startup recovery resets interrupted processing jobs and recovers embeddings"
    );
  }

  // 7f. Image replacement & deletion prevent stale retry jobs from updating the wrong image
  {
    const { itemsMap, jobsList, ItemModel, JobModel } = createMockStores(
      [
        {
          _id: "item_replace",
          status: "open",
          images: ["https://img/new.jpg"], // old.jpg was replaced!
          imageEmbeddings: [],
        },
      ],
      [
        {
          _id: "job_stale",
          item: "item_replace",
          imageUrl: "https://img/old.jpg",
          status: "pending",
          attempts: 0,
          maxAttempts: 4,
          nextRetryAt: new Date(0),
        },
      ]
    );

    let embedCalls = 0;
    const res = await processRetryJob(jobsList[0], {
      ItemModel,
      JobModel,
      generateEmbeddingFn: async () => {
        embedCalls++;
        return { imageUrl: "https://img/old.jpg", embedding: VEC_WALLET_A };
      },
    });
    assert(
      res.status === "cancelled" &&
        res.reason === "image_removed" &&
        embedCalls === 0 &&
        itemsMap.get("item_replace").imageEmbeddings.length === 0,
      "Image replacement cancels stale retry job without updating item"
    );

    // Explicit cancel on image deletion
    await enqueueFailedEmbeddings("item_replace", ["https://img/new.jpg"], {
      JobModel,
      scheduleTimer: false,
    });
    const cancelledCount = await cancelRetryJobsForItem("item_replace", ["https://img/new.jpg"], {
      JobModel,
    });
    assert(
      cancelledCount === 1 && jobsList.find((j) => j.imageUrl === "https://img/new.jpg").status === "cancelled",
      "Image deletion cancels pending retry jobs for the deleted image"
    );
  }

  console.log(`\n=== Test Summary: ${passed} Passed, ${failed} Failed ===`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error("Test execution error:", err);
  process.exit(1);
});
