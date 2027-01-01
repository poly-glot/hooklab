import { assertEquals } from "@std/assert";
import { withFakeBackend } from "../../testing/fake-backend.ts";
import {
  quotaToday,
  reserveBytes,
  reserveQuestion,
  todayKey,
} from "../report-quota.ts";

const MEBIBYTE = 1024 * 1024;

Deno.test("questions that arrive together cannot pass the daily limit", async () => {
  await withFakeBackend({}, async (backend) => {
    const errors = await Promise.all(
      Array.from(
        { length: 10 },
        () => reserveQuestion(quotaToday("guest"), true),
      ),
    );

    assertEquals(errors.filter((error) => error === null).length, 2);
    assertEquals(
      backend.documents.get(`report_quotas/guest_${todayKey()}`)?.queriesUsed,
      2,
    );
  });
});

Deno.test("queries that arrive together cannot pass the daily scan budget", async () => {
  await withFakeBackend({}, async (backend) => {
    const errors = await Promise.all(
      Array.from(
        { length: 10 },
        () => reserveBytes(quotaToday("guest"), true, 30 * MEBIBYTE),
      ),
    );

    assertEquals(errors.filter((error) => error === null).length <= 3, true);
    assertEquals(
      Number(
        backend.documents.get(`report_quotas/guest_${todayKey()}`)?.bytesUsed,
      ) <= 100 * MEBIBYTE,
      true,
    );
  });
});
