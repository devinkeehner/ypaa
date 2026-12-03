import type { Payload } from "payload";
import { getApnsConfiguration, reportApnsConfigurationIssue } from "./apns";

// Midnight in Hartford after the final conference day, January 3, 2027.
export const MOBILE_PUSH_EXPIRES_AT = "2027-01-04T05:00:00.000Z";
export const MOBILE_PUSH_CUTOFF = Date.parse(MOBILE_PUSH_EXPIRES_AT);

export function mobilePushEnabled() {
  return process.env.MOBILE_PUSH_ENABLED?.trim() === "1";
}

export function mobilePushAvailability() {
  if (Date.now() >= MOBILE_PUSH_CUTOFF) return { status: 410 } as const;
  const configuration = mobilePushEnabled() ? getApnsConfiguration() : reportApnsConfigurationIssue("push_disabled");
  return configuration ? { status: 204, configuration } as const : { status: 503 } as const;
}

type SubscriptionCollection = "mobile-push-subscriptions" | "program-release-subscriptions";
const retentionSetup = new WeakMap<object, Map<SubscriptionCollection, Promise<void>>>();

export async function ensureMobilePushRetention(payload: Payload, collection: SubscriptionCollection = "mobile-push-subscriptions") {
  const db = payload.db.connection.db;
  if (!db) throw new Error("mobile_push_database_unavailable");

  let setups = retentionSetup.get(db);
  if (!setups) {
    setups = new Map();
    retentionSetup.set(db, setups);
  }
  let setup = setups.get(collection);
  if (!setup) {
    const name = payload.db.collections[collection].collection.name;
    const subscriptions = db.collection(name);
    const expiresAt = new Date(MOBILE_PUSH_CUTOFF);
    setup = (async () => {
      await subscriptions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
      // Older subscriptions lack a BSON date. Backfill without reading tokens.
      await subscriptions.updateMany({ expiresAt: { $ne: expiresAt } }, { $set: { expiresAt } });
    })();
    setups.set(collection, setup);
  }
  try {
    await setup;
  } catch (error) {
    if (setups.get(collection) === setup) setups.delete(collection);
    throw error;
  }
}
