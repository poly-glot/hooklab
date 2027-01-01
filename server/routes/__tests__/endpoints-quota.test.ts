import { assertEquals } from "@std/assert";
import { app } from "../../main.ts";
import {
  type FakeBackend,
  withFakeBackend,
} from "../../testing/fake-backend.ts";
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

function post(
  path: string,
  userId: string,
  provider: string,
  body?: string,
): Promise<Response> {
  const claims = btoa(JSON.stringify({
    sub: userId,
    firebase: { sign_in_provider: provider },
  }));

  return Promise.resolve(app.request(path, {
    method: "POST",
    headers: { Authorization: `Bearer header.${claims}.signature` },
    body,
  }));
}

function createEndpoint(userId: string, provider: string): Promise<Response> {
  const body = JSON.stringify({ name: "Another" });
  return post("/api/endpoints", userId, provider, body);
}

function seed(userId: string): Promise<Response> {
  return post("/api/auth/seed", userId, "anonymous");
}

async function statusesOf(requests: Promise<Response>[]): Promise<number[]> {
  const responses = await Promise.all(requests);
  await Promise.all(responses.map((response) => response.body?.cancel()));
  return responses.map((response) => response.status);
}

function countEndpoints(backend: FakeBackend): number {
  return [...backend.documents.keys()].filter((path) =>
    path.startsWith("endpoints/")
  ).length;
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

Deno.test("requests that arrive together cannot pass the endpoint limit", async () => {
  await withFakeBackend({
    "users/parallel": { isAnonymous: true },
    ...endpointsOwnedBy("parallel", 7),
  }, async (backend) => {
    const statuses = await statusesOf(
      Array.from({ length: 40 }, () => createEndpoint("parallel", "anonymous")),
    );

    assertEquals(statuses.filter((status) => status === 201).length, 3);
    assertEquals(countEndpoints(backend), 10);
    assertEquals(backend.documents.get("users/parallel")?.endpointCount, 10);
  });
});

Deno.test("requests that arrive together for a new user cannot pass the limit", async () => {
  await withFakeBackend(endpointsOwnedBy("fresh", 9), async (backend) => {
    await statusesOf(
      Array.from({ length: 5 }, () => createEndpoint("fresh", "anonymous")),
    );

    assertEquals(countEndpoints(backend), 10);
  });
});

Deno.test("demo data fills only the places a guest has left", async () => {
  await withFakeBackend({
    "users/late": { isAnonymous: true },
    ...endpointsOwnedBy("late", 8),
  }, async (backend) => {
    assertEquals(await statusesOf([seed("late")]), [200]);
    assertEquals(countEndpoints(backend), 10);
    assertEquals(backend.documents.get("users/late"), {
      isAnonymous: true,
      seeded: true,
      endpointCount: 10,
    });
  });
});

Deno.test("demo data requested twice at once is created once", async () => {
  await withFakeBackend({
    "users/twice": { isAnonymous: true },
  }, async (backend) => {
    assertEquals(await statusesOf([seed("twice"), seed("twice")]), [200, 200]);
    assertEquals(countEndpoints(backend), 6);
  });
});

Deno.test("a failed count of the user's endpoints refuses a new one", async () => {
  await withFakeBackend({ "users/unknown": {} }, async (backend) => {
    const answer = globalThis.fetch;
    globalThis.fetch = (input, init) =>
      String(input).endsWith(":runQuery")
        ? Promise.resolve(Response.json({ error: {} }, { status: 503 }))
        : answer(input, init);

    assertEquals(
      await statusesOf([createEndpoint("unknown", "anonymous")]),
      [500],
    );
    assertEquals(countEndpoints(backend), 0);
  });
});

function deleteEndpoint(userId: string, id: string): Promise<Response> {
  const claims = btoa(JSON.stringify({ sub: userId }));

  return Promise.resolve(app.request(`/api/endpoints/${id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer header.${claims}.signature` },
  }));
}

Deno.test("deleting one endpoint many times at once counts it once", async () => {
  await withFakeBackend({
    "users/owner": { endpointCount: 2 },
    ...endpointsOwnedBy("owner", 2),
  }, async (backend) => {
    const statuses = await statusesOf(
      Array.from({ length: 20 }, () => deleteEndpoint("owner", "owner-0")),
    );

    assertEquals(statuses.filter((status) => status === 200).length, 1);
    assertEquals(statuses.filter((status) => status === 404).length, 19);
    assertEquals(backend.documents.get("users/owner")?.endpointCount, 1);
    assertEquals(countEndpoints(backend), 1);
  });
});

Deno.test("deleting the last endpoint never leaves a negative count", async () => {
  await withFakeBackend({
    "users/stale": { endpointCount: 0 },
    ...endpointsOwnedBy("stale", 1),
  }, async (backend) => {
    assertEquals(await statusesOf([deleteEndpoint("stale", "stale-0")]), [200]);
    assertEquals(backend.documents.get("users/stale")?.endpointCount, 0);
  });
});

Deno.test("deleting another user's endpoint changes nothing", async () => {
  await withFakeBackend({
    "users/stranger": { endpointCount: 3 },
    ...endpointsOwnedBy("owner", 1),
  }, async (backend) => {
    assertEquals(
      await statusesOf([deleteEndpoint("stranger", "owner-0")]),
      [404],
    );
    assertEquals(backend.documents.get("users/stranger")?.endpointCount, 3);
    assertEquals(countEndpoints(backend), 1);
  });
});
