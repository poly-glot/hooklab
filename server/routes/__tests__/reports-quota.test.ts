import { assertEquals } from "@std/assert";
import { encodeBase64Url } from "@std/encoding/base64url";
import { app } from "../../main.ts";
import {
  type FakeBackend,
  withFakeBackend,
} from "../../testing/fake-backend.ts";

const TODAY = new Date().toISOString().slice(0, 10);
const UNANSWERABLE = { select_columns: "", explanation: "Not available." };
const ANSWERABLE = {
  select_columns: "COUNT(*) AS total",
  explanation: "Counts requests.",
  suggestedFormat: "table",
};

function askAsGuest(userId: string): Promise<Response> {
  const claims = encodeBase64Url(JSON.stringify({
    sub: userId,
    firebase: { sign_in_provider: "anonymous" },
  }));

  return Promise.resolve(app.request("/api/reports/query", {
    method: "POST",
    headers: { Authorization: `Bearer header.${claims}.signature` },
    body: JSON.stringify({
      question: "How many?",
      duration: "7d",
      format: "table",
    }),
  }));
}

function answerWith(fragments: unknown) {
  return ({ url }: Request) => {
    if (url.includes("aiplatform")) {
      return {
        candidates: [{
          content: { parts: [{ text: JSON.stringify(fragments) }] },
        }],
      };
    }
    return {
      statistics: { totalBytesProcessed: "1024" },
      totalBytesProcessed: "1024",
    };
  };
}

function usage(backend: FakeBackend, userId: string) {
  const { queriesUsed, bytesUsed } =
    backend.documents.get(`report_quotas/${userId}_${TODAY}`) ?? {};
  return { queriesUsed, bytesUsed };
}

Deno.test("a guest at the question limit is refused before the model is called", async () => {
  await withFakeBackend({
    [`report_quotas/spent_${TODAY}`]: {
      userId: "spent",
      date: TODAY,
      queriesUsed: 2,
    },
  }, async (backend) => {
    const response = await askAsGuest("spent");

    assertEquals(response.status, 429);
    assertEquals(backend.calls.filter((url) => url.includes("aiplatform")), []);
    await response.body?.cancel();
  }, answerWith(ANSWERABLE));
});

Deno.test("a question the model cannot answer still counts against the limit", async () => {
  await withFakeBackend({}, async (backend) => {
    const response = await askAsGuest("curious");

    assertEquals(usage(backend, "curious").queriesUsed, 1);
    await response.body?.cancel();
  }, answerWith(UNANSWERABLE));
});

Deno.test("an answered question counts once, with the bytes it scanned", async () => {
  await withFakeBackend({}, async (backend) => {
    const response = await askAsGuest("answered");

    assertEquals(response.status, 200);
    assertEquals(usage(backend, "answered"), {
      queriesUsed: 1,
      bytesUsed: 1024,
    });
    assertEquals((await response.json()).quota.queriesUsed, 1);
  }, answerWith(ANSWERABLE));
});

Deno.test("a query that fails gives back the bytes it reserved", async () => {
  await withFakeBackend({}, async (backend) => {
    const answer = globalThis.fetch;
    globalThis.fetch = (input, init) =>
      String(input).endsWith("/queries")
        ? Promise.resolve(new Response("failed", { status: 500 }))
        : answer(input, init);
    const response = await askAsGuest("unlucky");

    assertEquals(response.status, 502);
    assertEquals(usage(backend, "unlucky"), { queriesUsed: 1, bytesUsed: 0 });
    await response.body?.cancel();
  }, answerWith(ANSWERABLE));
});

Deno.test("bytes reserved before midnight are corrected on the same day", async () => {
  const TOMORROW = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const realToISOString = Date.prototype.toISOString;

  await withFakeBackend({}, async (backend) => {
    const answer = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      if (!String(input).endsWith("/queries")) return answer(input, init);

      Date.prototype.toISOString = () => `${TOMORROW}T00:00:01.000Z`;
      return Promise.resolve(new Response("failed", { status: 500 }));
    };

    try {
      const response = await askAsGuest("midnight");
      await response.body?.cancel();
    } finally {
      Date.prototype.toISOString = realToISOString;
    }

    assertEquals(usage(backend, "midnight"), { queriesUsed: 1, bytesUsed: 0 });
    assertEquals(
      backend.documents.has(`report_quotas/midnight_${TOMORROW}`),
      false,
    );
  }, answerWith(ANSWERABLE));
});
