export const DEFAULT_MONGO_DB_NAME = "lostfoundDB";

/**
 * Resolve the target MongoDB database name from MONGO_DB_NAME.
 * Falls back to "lostfoundDB" so Mongoose never silently connects to "test".
 */
export function getMongoDbName(env = process.env) {
  const configured = typeof env?.MONGO_DB_NAME === "string" ? env.MONGO_DB_NAME.trim() : "";
  return configured || DEFAULT_MONGO_DB_NAME;
}

/**
 * Build Mongoose connection options with an explicit dbName.
 */
export function getMongoConnectOptions(overrides = {}, env = process.env) {
  return {
    ...overrides,
    dbName: getMongoDbName(env),
  };
}
