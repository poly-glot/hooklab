import { assertEquals } from "@std/assert";
import { app } from "../../main.ts";
import { withFakeBackend } from "../../testing/fake-backend.ts";

const TODAY = new Date().toISOString().slice(0, 10);

function ownerWithUsage(isAnonymous: boolean, requestsUsed: number) {
  return {
    "users/owner": { isAnonymous },
    [`webhook_quotas/owner_${TODAY}`]: {
      userId: "owner",
      date: TODAY,
      requestsUsed,
    },
    "endpoints/counted": { userId: "owner", isActive: true, script: "" },
  };
}

const limitCases: [string, boolean, number, number][] = [
  ["guest under the limit", true, 99, 200],
  ["guest at the limit", true, 100, 429],
  ["registered user past the guest limit", false, 100, 200],
  ["registered user at the limit", false, 10_000, 429],
];

for (const [label, isAnonymous, requestsUsed, status] of limitCases) {
  Deno.test(`daily webhook limit: ${label} gets ${status}`, async () => {
    await withFakeBackend(
      ownerWithUsage(isAnonymous, requestsUsed),
      async () => {
        const response = await app.request("/w/counted");

        assertEquals(response.status, status);
        await response.body?.cancel();
      },
    );
  });
}

Deno.test("an owner whose account tier is unknown gets the guest limit", async () => {
  await withFakeBackend({
    ...ownerWithUsage(true, 100),
    "users/owner": { seeded: true },
  }, async () => {
    const response = await app.request("/w/counted");

    assertEquals(response.status, 429);
    await response.body?.cancel();
  });
});

Deno.test("each accepted webhook adds one to the owner's daily count", async () => {
  await withFakeBackend(ownerWithUsage(true, 98), async (backend) => {
    for (const expected of [200, 200, 429]) {
      const response = await app.request("/w/counted");

      assertEquals(response.status, expected);
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    assertEquals(
      backend.documents.get(`webhook_quotas/owner_${TODAY}`)?.requestsUsed,
      100,
    );
  });
});

Deno.test("webhooks that arrive together cannot pass the daily limit", async () => {
  await withFakeBackend(ownerWithUsage(true, 90), async (backend) => {
    const responses = await Promise.all(
      Array.from({ length: 40 }, () => app.request("/w/counted")),
    );
    await Promise.all(responses.map((response) => response.body?.cancel()));

    assertEquals(
      responses.filter((response) => response.status === 200).length,
      10,
    );
    assertEquals(
      backend.documents.get(`webhook_quotas/owner_${TODAY}`)?.requestsUsed,
      100,
    );
  });
});

Deno.test("the daily cleanup removes counts from earlier days", async () => {
  await withFakeBackend({
    ...ownerWithUsage(true, 5),
    "webhook_quotas/owner_2020-01-01": { userId: "owner", date: "2020-01-01" },
  }, async (backend) => {
    const response = await app.request("/api/internal/cleanup", {
      method: "POST",
    });

    assertEquals(response.status, 200);
    assertEquals(
      [...backend.documents.keys()].filter((path) =>
        path.startsWith("webhook_quotas/")
      ),
      [`webhook_quotas/owner_${TODAY}`],
    );
    await response.body?.cancel();
  });
});
