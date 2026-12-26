/**
 * Single Category Compatibility & Normalization Module
 *
 * Design principles:
 * - Never overwrites or deletes an item's original `category` value.
 * - Uses strict approved category compatibility to eliminate false matches.
 * - Resolves legacy broad categories (`electronics`, `accessories`, `other`, etc.)
 *   using deterministic word-boundary keyword classification on title + description.
 * - Never allows charger and headset to match just because both are `electronics`.
 */

export const CANONICAL_CATEGORIES = [
  "wallet",
  "purse",
  "phone",
  "charger",
  "headset",
  "glasses",
  "laptop",
  "bags",
  "documents",
  "keys",
  "clothing",
  "jewelry",
  "pets",
];

/**
 * Approved strict compatibility matrix.
 * Key: canonical (or legacy unresolved) category
 * Value: array of compatible target categories
 */
export const CATEGORY_COMPATIBILITY = Object.freeze({
  wallet: ["wallet", "purse"],
  purse: ["purse", "wallet", "bags"],
  phone: ["phone"],
  charger: ["charger"],
  headset: ["headset"],
  glasses: ["glasses"],
  laptop: ["laptop"],
  bags: ["bags", "purse"],
  documents: ["documents"],
  keys: ["keys"],
  clothing: ["clothing"],
  jewelry: ["jewelry"],
  pets: ["pets"],
  // Unresolved broad categories only match their exact unresolved bucket
  // (never cross-matched with granular categories like charger vs headset).
  electronics: ["electronics"],
  accessories: ["accessories"],
  other: ["other"],
});

/**
 * Broad/legacy category values that should trigger deterministic keyword classification
 * from title + description.
 */
export const BROAD_LEGACY_CATEGORIES = new Set([
  "electronics",
  "electronic",
  "accessories",
  "accessory",
  "personal items",
  "personal",
  "general",
  "misc",
  "miscellaneous",
  "other",
  "others",
  "unknown",
  "",
]);

/**
 * Direct alias normalization (exact lower-case string match on category field).
 */
export const CATEGORY_ALIASES = Object.freeze({
  // Wallet
  wallet: "wallet",
  wallets: "wallet",
  billfold: "wallet",
  cardholder: "wallet",
  "card holder": "wallet",
  "money clip": "wallet",

  // Purse
  purse: "purse",
  purses: "purse",
  clutch: "purse",
  "coin purse": "purse",
  pouch: "purse",

  // Phone
  phone: "phone",
  phones: "phone",
  smartphone: "phone",
  smartphones: "phone",
  iphone: "phone",
  android: "phone",
  mobile: "phone",
  "mobile phone": "phone",
  "cell phone": "phone",
  cellphone: "phone",

  // Charger
  charger: "charger",
  chargers: "charger",
  adapter: "charger",
  "power adapter": "charger",
  "power bank": "charger",
  powerbank: "charger",
  "charging cable": "charger",
  "usb cable": "charger",
  cable: "charger",

  // Headset
  headset: "headset",
  headsets: "headset",
  headphone: "headset",
  headphones: "headset",
  earbud: "headset",
  earbuds: "headset",
  earphone: "headset",
  earphones: "headset",
  airpod: "headset",
  airpods: "headset",
  earpod: "headset",
  earpods: "headset",
  earpad: "headset",
  earpads: "headset",
  earpode: "headset",
  earpodes: "headset",
  earpiece: "headset",

  // Glasses
  glasses: "glasses",
  "eye glass": "glasses",
  "eye glasses": "glasses",
  eyeglass: "glasses",
  eyeglasses: "glasses",
  sunglass: "glasses",
  sunglasses: "glasses",
  spectacles: "glasses",
  eyewear: "glasses",
  shades: "glasses",

  // Laptop
  laptop: "laptop",
  laptops: "laptop",
  macbook: "laptop",
  chromebook: "laptop",
  notebook: "laptop",
  ultrabook: "laptop",
  computer: "laptop",

  // Bags
  bag: "bags",
  bags: "bags",
  backpack: "bags",
  backpacks: "bags",
  handbag: "bags",
  handbags: "bags",
  tote: "bags",
  duffel: "bags",
  duffle: "bags",
  luggage: "bags",
  suitcase: "bags",
  briefcase: "bags",
  satchel: "bags",
  bookbag: "bags",

  // Documents
  document: "documents",
  documents: "documents",
  doc: "documents",
  docs: "documents",
  id: "documents",
  "id card": "documents",
  "id cards": "documents",
  passport: "documents",
  license: "documents",
  "driver license": "documents",
  "drivers license": "documents",
  "driver's license": "documents",
  certificate: "documents",
  paper: "documents",
  papers: "documents",
  card: "documents",
  cards: "documents",

  // Keys
  key: "keys",
  keys: "keys",
  keychain: "keys",
  "car key": "keys",
  "car keys": "keys",
  "house key": "keys",
  "house keys": "keys",
  "key fob": "keys",

  // Clothing
  clothing: "clothing",
  clothes: "clothing",
  cloth: "clothing",
  apparel: "clothing",
  jacket: "clothing",
  coat: "clothing",
  shirt: "clothing",
  hoodie: "clothing",
  sweater: "clothing",
  jeans: "clothing",
  pants: "clothing",
  dress: "clothing",
  shoes: "clothing",
  sneakers: "clothing",
  hat: "clothing",
  cap: "clothing",
  scarf: "clothing",

  // Jewelry
  jewelry: "jewelry",
  jewellery: "jewelry",
  ring: "jewelry",
  rings: "jewelry",
  necklace: "jewelry",
  bracelet: "jewelry",
  earring: "jewelry",
  earrings: "jewelry",
  watch: "jewelry",
  watches: "jewelry",
  smartwatch: "jewelry",
  pendant: "jewelry",

  // Pets
  pet: "pets",
  pets: "pets",
  dog: "pets",
  puppy: "pets",
  cat: "pets",
  kitten: "pets",
  bird: "pets",
  parrot: "pets",
  rabbit: "pets",
  animal: "pets",

  // Broad legacy buckets (preserved for keyword refinement)
  electronic: "electronics",
  electronics: "electronics",
  accessory: "accessories",
  accessories: "accessories",
  other: "other",
  others: "other",
  general: "other",
  "personal items": "other",
  personal: "other",
  misc: "other",
  miscellaneous: "other",
});

/**
 * Deterministic keyword classifier rules in priority order.
 * Higher-specificity compound terms (e.g., "iphone charger", "laptop bag")
 * are evaluated before generic device nouns ("iphone", "laptop").
 */
const KEYWORD_RULES = [
  // Compound disambiguation rules first
  {
    category: "charger",
    pattern:
      /\b(charger|chargers|charging cable|charging brick|charging pad|power adapter|wall adapter|ac adapter|usb[- ]?c cable|lightning cable|usb cable|magsafe charger|power ?bank)\b/i,
  },
  {
    category: "bags",
    pattern:
      /\b(laptop bag|computer bag|messenger bag|duffel bag|duffle bag|gym bag|school bag|tote bag|shoulder bag|crossbody bag|camera bag|backpack|knapsack|rucksack|handbag|briefcase|satchel|suitcase|luggage|bookbag)\b/i,
  },
  {
    category: "headset",
    pattern:
      /\b(headsets?|headphones?|earbuds?|earphones?|airpods?|earpods?|earpads?|earpodes?|earpiece|galaxy buds|beats solo|beats studio)\b/i,
  },
  {
    category: "glasses",
    pattern:
      /(?:\b(eye ?glass(?:es)?|eyeglasses?|sunglasses?|spectacles|eyewear|reading glasses|prescription glasses|ray[- ]?bans?|glasses|shades)\b|^\s*glass\s*$)/i,
  },
  {
    category: "wallet",
    pattern: /\b(wallet|wallets|billfold|bifold|trifold|card ?holder|money clip)\b/i,
  },
  {
    category: "purse",
    pattern: /\b(purse|purses|clutch|coin purse|wristlet|makeup pouch|pouch)\b/i,
  },
  {
    category: "laptop",
    pattern:
      /\b(laptop|laptops|macbook|chromebook|ultrabook|thinkpad|dell xps|surface laptop|notebook pc)\b/i,
  },
  {
    category: "phone",
    pattern:
      /\b(iphone|smartphone|cell ?phone|mobile phone|android phone|samsung galaxy|google pixel|oneplus|xiaomi|redmi|oppo|vivo|phone|phones)\b/i,
  },
  {
    category: "keys",
    pattern:
      /\b(car keys?|house keys?|apartment keys?|bike keys?|key ?fob|key ?chain|key ?ring|keys|key)\b/i,
  },
  {
    category: "documents",
    pattern:
      /\b(passport|id card|student id|national id|driver'?s? license|driving license|green card|visa|birth certificate|certificate|diploma|bank card|credit card|debit card|social security|documents?|paperwork)\b/i,
  },
  {
    category: "jewelry",
    pattern:
      /\b(wedding rings?|engagement rings?|necklaces?|bracelets?|earrings?|wristwatches?|smartwatches?|watches?|pendants?|anklets?|brooch(?:es)?|jewel(?:ry|lery)|gold chains?|silver chains?|rings?)\b/i,
  },
  {
    category: "clothing",
    pattern:
      /\b(jacket|coat|hoodie|sweater|t[- ]?shirt|shirt|pants|jeans|shorts|dress|skirt|scarf|beanie|gloves|sneakers|boots|shoes|uniform|jersey|clothing|clothes|apparel|hat|cap)\b/i,
  },
  {
    category: "pets",
    pattern:
      /\b(dog|puppy|cat|kitten|parrot|bird|rabbit|bunny|hamster|guinea pig|turtle|pet)\b/i,
  },
  {
    // Generic bag word after specific rules (so "laptop bag" already hit bags and "coin purse" hit purse)
    category: "bags",
    pattern: /\b(bags?|tote|duffel|duffle)\b/i,
  },
  {
    // Generic charging terms fallback
    category: "charger",
    pattern: /\b(adapter|charging|usb[- ]?c|cable|wires?)\b/i,
  },
];

/**
 * Normalize a raw category string (trim + lowercase + alias resolution).
 */
export function normalizeRawCategory(rawCategory = "") {
  if (typeof rawCategory !== "string") return "";
  const cleaned = rawCategory.trim().toLowerCase().replace(/\s+/g, " ");
  if (!cleaned) return "";
  return CATEGORY_ALIASES[cleaned] || cleaned;
}

/**
 * Deterministically classify an item category from its title only.
 * Used to override misfiled categories using strong, unambiguous title keywords
 * without letting weak description keywords override a reliable category.
 *
 * @param {string} title
 * @returns {string|null} Canonical category or null if no title keyword matched
 */
export function classifyCategoryFromTitle(title = "") {
  const safeTitle = typeof title === "string" ? title : "";
  if (!safeTitle) return null;
  for (const rule of KEYWORD_RULES) {
    if (rule.pattern.test(safeTitle)) {
      return rule.category;
    }
  }
  return null;
}

/**
 * Deterministically classify an item category from its title and description.
 * Checks title first for higher precision, then combined title + description.
 *
 * @param {string} title
 * @param {string} description
 * @returns {string|null} Canonical category or null if no keyword matched
 */
export function classifyCategoryFromText(title = "", description = "") {
  const safeTitle = typeof title === "string" ? title : "";
  const safeDesc = typeof description === "string" ? description : "";

  const fromTitle = classifyCategoryFromTitle(safeTitle);
  if (fromTitle) {
    return fromTitle;
  }

  const combined = `${safeTitle} ${safeDesc}`.trim();
  if (combined) {
    for (const rule of KEYWORD_RULES) {
      if (rule.pattern.test(combined)) {
        return rule.category;
      }
    }
  }

  return null;
}

/**
 * Resolve the normalized category for an item without mutating `item.category`.
 *
 * Resolution order:
 * 1. If raw `category` is an explicit granular canonical category or alias -> return it
 *    authoritatively without overriding it using title keywords.
 * 2. If raw `category` is a broad legacy bucket (`electronics`, `accessories`, `other`, etc.)
 *    or unknown/missing -> run deterministic keyword classification on title + description.
 * 3. If keyword classification finds nothing -> keep safe fallback bucket (`electronics`,
 *    `accessories`, or `other`).
 *
 * @param {{ category?: string, title?: string, description?: string, normalizedCategory?: string }} item
 * @returns {string}
 */
export function resolveNormalizedCategory(item = {}) {
  const rawNormalized = normalizeRawCategory(item.category);

  // Explicit canonical category is authoritative and never overridden by title keywords
  if (CANONICAL_CATEGORIES.includes(rawNormalized)) {
    return rawNormalized;
  }

  // Broad legacy or unknown category: attempt deterministic keyword classification
  const classified = classifyCategoryFromText(item.title, item.description);
  if (classified) {
    return classified;
  }

  // Respect existing normalizedCategory if already valid and no raw granular category exists
  if (
    item.normalizedCategory &&
    CANONICAL_CATEGORIES.includes(item.normalizedCategory)
  ) {
    return item.normalizedCategory;
  }

  // Keep broad bucket distinct so broad electronics never cross-match charger/headset
  if (rawNormalized === "electronics") return "electronics";
  if (rawNormalized === "accessories") return "accessories";
  return "other";
}

/**
 * Get strictly compatible normalized categories for a given category.
 *
 * @param {string} category
 * @returns {string[]}
 */
export function getCompatibleCategories(category) {
  const norm = normalizeRawCategory(category) || "other";
  const compat = CATEGORY_COMPATIBILITY[norm];
  if (compat) {
    return [...compat];
  }
  // Unknown custom category only matches itself
  return [norm];
}

/**
 * Check if two resolved categories are compatible under strict rules.
 *
 * @param {string} catA
 * @param {string} catB
 * @returns {boolean}
 */
export function areCategoriesCompatible(catA, catB) {
  if (!catA || !catB) return false;
  const normA = normalizeRawCategory(catA);
  const normB = normalizeRawCategory(catB);
  if (!normA || !normB) return false;
  return getCompatibleCategories(normA).includes(normB);
}

/**
 * Compute category similarity score between two resolved normalized categories.
 * - 1.0 for exact canonical match (e.g. wallet <-> wallet)
 * - 0.8 for approved cross-category match (e.g. wallet <-> purse, bags <-> purse)
 * - 0.6 for unresolved broad legacy bucket match (e.g. electronics <-> electronics)
 * - 0.0 for incompatible categories
 */
export function computeCategoryScore(normCatA, normCatB) {
  if (!normCatA || !normCatB) return 0;
  if (!areCategoriesCompatible(normCatA, normCatB)) return 0;
  if (normCatA === normCatB) {
    return CANONICAL_CATEGORIES.includes(normCatA) ? 1.0 : 0.6;
  }
  return 0.8;
}

/**
 * Gather raw category strings (case-insensitive regex values) that could map
 * to any of the given target canonical categories.
 * Used ONLY to include un-migrated legacy documents (where `normalizedCategory` is null/missing)
 * during MongoDB pre-filtering before backfill is completed.
 *
 * @param {string[]} compatibleCategories
 * @returns {RegExp[]}
 */
export function getLegacyCategoryRegexes(compatibleCategories = []) {
  const compatSet = new Set(compatibleCategories);
  const rawNames = new Set(compatibleCategories);

  for (const [alias, canonical] of Object.entries(CATEGORY_ALIASES)) {
    if (compatSet.has(canonical)) {
      rawNames.add(alias);
    }
  }

  // Include broad legacy categories so un-migrated records (e.g. category: "electronics"
  // titled "iPhone Charger") are inspected and then strictly filtered by resolved normalizedCategory.
  for (const broad of BROAD_LEGACY_CATEGORIES) {
    if (broad) rawNames.add(broad);
  }

  const escaped = Array.from(rawNames).map((s) =>
    s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  );
  if (escaped.length === 0) return [];
  return [new RegExp(`^\\s*(${escaped.join("|")})\\s*$`, "i")];
}

/**
 * Build a MongoDB pre-filter condition for compatible opposite-type candidates.
 * Uses the indexed `normalizedCategory` field for migrated/new items, and gracefully
 * supports un-migrated items whose `normalizedCategory` has not been backfilled yet.
 *
 * @param {string} targetNormalizedCategory
 * @returns {Object} MongoDB filter clause
 */
export function buildCategoryPreFilter(targetNormalizedCategory) {
  const compatible = getCompatibleCategories(targetNormalizedCategory);
  const legacyRegexes = getLegacyCategoryRegexes(compatible);

  const missingNormalized = {
    $or: [
      { normalizedCategory: { $exists: false } },
      { normalizedCategory: null },
      { normalizedCategory: "" },
    ],
  };

  if (legacyRegexes.length === 0) {
    return { normalizedCategory: { $in: compatible } };
  }

  return {
    $or: [
      { normalizedCategory: { $in: compatible } },
      {
        $and: [
          missingNormalized,
          { category: { $in: legacyRegexes } },
        ],
      },
    ],
  };
}
