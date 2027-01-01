import { assertEquals } from "@std/assert";
import { MAX_INCOMING_BODY_SIZE } from "../../config.ts";
import { app } from "../../main.ts";
import { withFakeBackend } from "../../testing/fake-backend.ts";

const CHUNK_SIZE = 65_536;
const ENDPOINT = {
  "users/owner": { isAnonymous: false },
  "endpoints/open": {
    userId: "owner",
    isActive: true,
    script: "return { body: String(request.body.length) };",
  },
};

function streamOf(totalBytes: number) {
  let sentBytes = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sentBytes >= totalBytes) return controller.close();
      const size = Math.min(CHUNK_SIZE, totalBytes - sentBytes);
      sentBytes += size;
      controller.enqueue(new Uint8Array(size).fill(97));
    },
  });

  return { body, sentBytes: () => sentBytes };
}

function post(path: string, body: BodyInit, headers = {}): Promise<Response> {
  return Promise.resolve(app.request(path, { method: "POST", body, headers }));
}

Deno.test("a streamed body over the limit is refused without reading the rest", async () => {
  await withFakeBackend(ENDPOINT, async () => {
    const { body, sentBytes } = streamOf(32 * MAX_INCOMING_BODY_SIZE);
    const response = await post("/w/open", body);

    assertEquals(response.status, 413);
    assertEquals(await response.json(), { error: "Request body too large" });
    assertEquals(sentBytes() < 2 * MAX_INCOMING_BODY_SIZE, true);
  });
});

Deno.test("a streamed body over the limit is not read whole by the API", async () => {
  await withFakeBackend({}, async () => {
    const claims = btoa(JSON.stringify({ sub: "owner" }));
    const { body, sentBytes } = streamOf(32 * MAX_INCOMING_BODY_SIZE);
    const response = await post("/api/endpoints", body, {
      Authorization: `Bearer header.${claims}.signature`,
    });

    assertEquals(response.status, 413);
    assertEquals(sentBytes() < 2 * MAX_INCOMING_BODY_SIZE, true);
    await response.body?.cancel();
  });
});

for (const path of ["/api/email-auth/send-link", "/api/reports/query"]) {
  Deno.test(`${path} says a streamed body over the limit is too large`, async () => {
    await withFakeBackend({}, async () => {
      const claims = btoa(JSON.stringify({ sub: `sender-of-${path}` }));
      const { body } = streamOf(2 * MAX_INCOMING_BODY_SIZE);
      const response = await post(path, body, {
        Authorization: `Bearer header.${claims}.signature`,
      });

      assertEquals(response.status, 413);
      await response.body?.cancel();
    });
  });

  Deno.test(`${path} says a body that is not JSON is invalid`, async () => {
    await withFakeBackend({}, async () => {
      const claims = btoa(JSON.stringify({ sub: `typo-of-${path}` }));
      const response = await post(path, "{", {
        Authorization: `Bearer header.${claims}.signature`,
      });

      assertEquals(response.status, 400);
      await response.body?.cancel();
    });
  });
}

Deno.test("a body whose declared length is over the limit is refused", async () => {
  await withFakeBackend(ENDPOINT, async () => {
    const response = await post("/w/open", "short", {
      "Content-Length": String(MAX_INCOMING_BODY_SIZE + 1),
    });

    assertEquals(response.status, 413);
    await response.body?.cancel();
  });
});

Deno.test("a streamed body at the limit is accepted whole", async () => {
  await withFakeBackend(ENDPOINT, async () => {
    const response = await post(
      "/w/open",
      streamOf(MAX_INCOMING_BODY_SIZE).body,
    );

    assertEquals(response.status, 200);
    assertEquals(await response.text(), String(MAX_INCOMING_BODY_SIZE));
  });
});
