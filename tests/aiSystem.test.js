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
import { processItemImages } from "../services/visionService.js";
import Item from "../models/Item.js";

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

  console.log(`\n=== Test Summary: ${passed} Passed, ${failed} Failed ===`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error("Test execution error:", err);
  process.exit(1);
});
