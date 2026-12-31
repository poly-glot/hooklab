import { assertEquals } from "@std/assert";
import { app } from "../../main.ts";
import { withFakeBackend } from "../../testing/fake-backend.ts";
import { checkEndpointQuota } from "../../utils/quota.ts";

const quotaCases: [string, number, boolean, boolean, number][] = [
  ["guest under the limit", 9, true, true, 10],
  ["guest at the limit", 10, true, false, 10],
  ["guest over the limit", 11, true, false, 10],
  ["registered user under the limit", 49, false, true, 50],
  ["registered user at the limit", 50, false, false, 50],
];

for (const [label, current, isAnonymous, allowed, maxEndpoints] of quotaCases) {
  Deno.test(`checkEndpointQuota: ${label}`, () => {
    assertEquals(checkEndpointQuota(current, isAnonymous), {
      allowed,
      maxEndpoints,
    });
  });
}

function endpointsOwnedBy(userId: string, count: number) {
  return Object.fromEntries(
    Array.from(
      { length: count },
      (_, index) => [`endpoints/${userId}-${index}`, { userId }],
    ),
  );
}

function createEndpoint(userId: string, provider: string): Promise<Response> {
  const claims = btoa(JSON.stringify({
    sub: userId,
    firebase: { sign_in_provider: provider },
  }));

  return Promise.resolve(app.request("/api/endpoints", {
    method: "POST",
    headers: { Authorization: `Bearer header.${claims}.signature` },
    body: JSON.stringify({ name: "Another" }),
  }));
}

Deno.test("a guest's limit counts real endpoints, not the numbers on their document", async () => {
  await withFakeBackend({
    "users/guest": { endpointCount: 0, quotas: { maxEndpoints: 999 } },
    ...endpointsOwnedBy("guest", 10),
  }, async () => {
    const response = await createEndpoint("guest", "anonymous");

    assertEquals(response.status, 429);
    await response.body?.cancel();
  });
});

Deno.test("an upgraded account gets the registered limit", async () => {
  await withFakeBackend({
    "users/upgraded": { endpointCount: 10, quotas: { maxEndpoints: 10 } },
    ...endpointsOwnedBy("upgraded", 10),
  }, async () => {
    const response = await createEndpoint("upgraded", "password");

    assertEquals(response.status, 201);
    await response.body?.cancel();
  });
});
