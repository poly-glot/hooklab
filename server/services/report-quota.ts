/**
 * Query quota tracking for the reporting system.
 *
 * Tracks per-user daily usage in Firestore to enforce cost limits.
 * Uses a date-keyed document per user for easy daily reset.
 */

import { REPORT_QUOTAS } from "../config.ts";
import type { QuotaStatus } from "../types.ts";
import { getDocument, incrementFields } from "./firebase-admin.ts";

const COLLECTION = "report_quotas";

export function todayKey(): string {
  return new Date().toISOString().split("T")[0]; // "2026-03-28"
}

export interface QuotaDay {
  userId: string;
  date: string;
}

export function quotaToday(userId: string): QuotaDay {
  return { userId, date: todayKey() };
}

export function quotaDocId({ userId, date }: QuotaDay): string {
  return `${userId}_${date}`;
}

interface QuotaDoc extends QuotaDay {
  queriesUsed: number;
  bytesUsed: number;
}

async function getQuotaDoc(quotaDay: QuotaDay): Promise<QuotaDoc> {
  const doc = await getDocument(COLLECTION, quotaDocId(quotaDay));

  return {
    ...quotaDay,
    queriesUsed: doc?.queriesUsed || 0,
    bytesUsed: doc?.bytesUsed || 0,
  };
}

/** Gets current quota status for a user */
export async function getQuotaStatus(
  quotaDay: QuotaDay,
  isAnonymous: boolean,
): Promise<QuotaStatus> {
  const doc = await getQuotaDoc(quotaDay);
  const tier = isAnonymous ? "guest" : "registered";
  const limits = REPORT_QUOTAS[tier];
  return {
    queriesUsed: doc.queriesUsed,
    queriesLimit: limits.maxQueriesPerDay,
    bytesUsed: doc.bytesUsed,
    bytesLimit: limits.maxBytesPerDay,
  };
}

export async function reserveWithinLimit(
  collection: string,
  quotaDay: QuotaDay,
  field: string,
  amount: number,
  limit: number,
): Promise<boolean> {
  const add = (delta: number) =>
    incrementFields(
      collection,
      quotaDocId(quotaDay),
      { ...quotaDay },
      { [field]: delta },
    );

  const totals = await add(amount);
  if (totals[field] <= limit) return true;

  await add(-amount);
  return false;
}

export async function reserveQuestion(
  quotaDay: QuotaDay,
  isAnonymous: boolean,
): Promise<string | null> {
  const { queriesUsed, queriesLimit } = await getQuotaStatus(
    quotaDay,
    isAnonymous,
  );
  const reserved = queriesUsed < queriesLimit &&
    await reserveWithinLimit(
      COLLECTION,
      quotaDay,
      "queriesUsed",
      1,
      queriesLimit,
    );
  if (reserved) return null;

  return `Daily query limit reached (${queriesLimit}). Try again tomorrow.`;
}

export async function reserveBytes(
  quotaDay: QuotaDay,
  isAnonymous: boolean,
  estimatedBytes: number,
): Promise<string | null> {
  const { bytesUsed, bytesLimit } = await getQuotaStatus(quotaDay, isAnonymous);
  const reserved = bytesUsed + estimatedBytes <= bytesLimit &&
    await reserveWithinLimit(
      COLLECTION,
      quotaDay,
      "bytesUsed",
      estimatedBytes,
      bytesLimit,
    );
  if (reserved) return null;

  const remaining = Math.max(0, bytesLimit - bytesUsed);
  const remainingMB = (remaining / (1024 * 1024)).toFixed(1);
  return `Daily data scan budget remaining: ${remainingMB} MB. This query would exceed it.`;
}

export async function correctReservedBytes(
  quotaDay: QuotaDay,
  difference: number,
): Promise<void> {
  if (difference === 0) return;

  await incrementFields(
    COLLECTION,
    quotaDocId(quotaDay),
    { ...quotaDay },
    { bytesUsed: difference },
  );
}
