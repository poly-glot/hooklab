import { WEBHOOKS_PER_DAY } from "../config.ts";
import { deleteByQuery, getDocument } from "./firebase-admin.ts";
import { quotaDocId, reserveWithinLimit, todayKey } from "./report-quota.ts";

const COLLECTION = "webhook_quotas";

export async function reserveWebhook(userId: string): Promise<string | null> {
  const [user, usage] = await Promise.all([
    getDocument("users", userId),
    getDocument(COLLECTION, quotaDocId(userId)),
  ]);
  const limit = user?.isAnonymous === false
    ? WEBHOOKS_PER_DAY.registered
    : WEBHOOKS_PER_DAY.guest;
  const reserved = (usage?.requestsUsed ?? 0) < limit &&
    await reserveWithinLimit(COLLECTION, userId, "requestsUsed", 1, limit);
  if (reserved) return null;

  return `Daily webhook limit reached (${limit}). Try again tomorrow.`;
}

export function deleteExpiredWebhookCounts(): Promise<number> {
  return deleteByQuery(COLLECTION, [
    { field: "date", op: "LESS_THAN", value: todayKey() },
  ]);
}
