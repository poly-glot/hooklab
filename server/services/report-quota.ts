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

export function quotaDocId(userId: string): string {
  return `${userId}_${todayKey()}`;
}

interface QuotaDoc {
  userId: string;
  date: string;
  queriesUsed: number;
  bytesUsed: number;
}

async function getQuotaDoc(userId: string): Promise<QuotaDoc> {
  const docId = quotaDocId(userId);
  const doc = await getDocument(COLLECTION, docId);
  if (doc && doc.date === todayKey()) {
    return {
      userId: doc.userId as string,
      date: doc.date as string,
      queriesUsed: (doc.queriesUsed as number) || 0,
      bytesUsed: (doc.bytesUsed as number) || 0,
    };
  }
  return { userId, date: todayKey(), queriesUsed: 0, bytesUsed: 0 };
}

/** Gets current quota status for a user */
export async function getQuotaStatus(
  userId: string,
  isAnonymous: boolean,
): Promise<QuotaStatus> {
  const doc = await getQuotaDoc(userId);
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
  userId: string,
  field: string,
  amount: number,
  limit: number,
): Promise<boolean> {
  const add = (delta: number) =>
    incrementFields(
      collection,
      quotaDocId(userId),
      { userId, date: todayKey() },
      { [field]: delta },
    );

  const totals = await add(amount);
  if (totals[field] <= limit) return true;

  await add(-amount);
  return false;
}

export async function reserveQuestion(
  userId: string,
  isAnonymous: boolean,
): Promise<string | null> {
  const { queriesUsed, queriesLimit } = await getQuotaStatus(
    userId,
    isAnonymous,
  );
  const reserved = queriesUsed < queriesLimit &&
    await reserveWithinLimit(
      COLLECTION,
      userId,
      "queriesUsed",
      1,
      queriesLimit,
    );
  if (reserved) return null;

  return `Daily query limit reached (${queriesLimit}). Try again tomorrow.`;
}

export async function reserveBytes(
  userId: string,
  isAnonymous: boolean,
  estimatedBytes: number,
): Promise<string | null> {
  const { bytesUsed, bytesLimit } = await getQuotaStatus(userId, isAnonymous);
  const reserved = bytesUsed + estimatedBytes <= bytesLimit &&
    await reserveWithinLimit(
      COLLECTION,
      userId,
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
  userId: string,
  difference: number,
): Promise<void> {
  if (difference === 0) return;

  await incrementFields(
    COLLECTION,
    quotaDocId(userId),
    { userId, date: todayKey() },
    { bytesUsed: difference },
  );
}
