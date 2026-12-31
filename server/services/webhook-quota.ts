import { WEBHOOKS_PER_DAY } from "../config.ts";
import {
  deleteByQuery,
  getDocument,
  incrementFields,
} from "./firebase-admin.ts";
import { quotaDocId, todayKey } from "./report-quota.ts";

const COLLECTION = "webhook_quotas";

export async function checkWebhookQuota(
  userId: string,
): Promise<string | null> {
  const [user, usage] = await Promise.all([
    getDocument("users", userId),
    getDocument(COLLECTION, quotaDocId(userId)),
  ]);
  const limit = user?.isAnonymous === false
    ? WEBHOOKS_PER_DAY.registered
    : WEBHOOKS_PER_DAY.guest;
  if ((usage?.requestsUsed ?? 0) < limit) return null;

  return `Daily webhook limit reached (${limit}). Try again tomorrow.`;
}

export function recordWebhook(userId: string): Promise<void> {
  return incrementFields(
    COLLECTION,
    quotaDocId(userId),
    { userId, date: todayKey() },
    { requestsUsed: 1 },
  );
}

export function deleteExpiredWebhookCounts(): Promise<number> {
  return deleteByQuery(COLLECTION, [
    { field: "date", op: "LESS_THAN", value: todayKey() },
  ]);
}
