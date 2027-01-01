import { assertEquals } from "@std/assert";
import type { ScriptResult } from "../../types.ts";
import { runScript } from "../script-runner.ts";

const REQUEST = { method: "GET", headers: {}, query: {}, body: "", url: "" };

const USE_CACHE = `async (cacheStorage) => {
  const cache = await cacheStorage.open("shared");
  const earlier = await cache.match("https://shared/");
  await cache.put("https://shared/", new Response("left behind"));
  return earlier ? await earlier.text() : "nothing";
}`;

const USE_WEB_STORAGE = `(storage) => {
  const earlier = storage.getItem("shared");
  storage.setItem("shared", "left behind");
  return earlier ?? "nothing";
}`;

const FORGE_CACHE_STORAGE = `() => {
  const brand = Object.getOwnPropertySymbols(new Headers())
    .find((symbol) => String(symbol).includes("brand"));
  return Object.create(real.CacheStorage.prototype, { [brand]: { value: brand } });
}`;

const USE_CACHE_IN_A_NESTED_WORKER = `new Promise((resolve, reject) => {
  const source = "(" + useCache + ")(caches).then(postMessage)";
  const worker = new real.Worker(
    "data:text/javascript," + encodeURIComponent(source),
    { type: "module" },
  );
  worker.onmessage = ({ data }) => resolve(data);
  worker.onerror = (event) => {
    event.preventDefault();
    reject(event);
  };
})`;

const STORES: [string, string][] = [
  ["localStorage", `(${USE_WEB_STORAGE})(real.localStorage)`],
  ["sessionStorage", `(${USE_WEB_STORAGE})(real.sessionStorage)`],
  ["caches", "useCache(real.caches)"],
  ["a rebuilt CacheStorage", `useCache((${FORGE_CACHE_STORAGE})())`],
  ["the caches of a nested Worker", USE_CACHE_IN_A_NESTED_WORKER],
];

function runInStore(use: string): Promise<ScriptResult> {
  return runScript(
    `const real = Function("return this")();
     const useCache = ${USE_CACHE};
     let found;
     try { found = await ${use}; } catch { found = "nothing"; }
     return { body: found };`,
    REQUEST,
  );
}

for (const [store, use] of STORES) {
  Deno.test(`a script finds nothing that an earlier one left in ${store}`, async () => {
    await runInStore(use);
    const { response } = await runInStore(use);

    assertEquals(response?.body, "nothing");
  });
}

Deno.test("a script has no store on disk to fill", async () => {
  const { response } = await runScript(
    `const real = Function("return this")();
     const block = "x".repeat(1_000_000);
     const fills = {
       caches: async (key) => {
         const cache = await real.caches.open("fill");
         await cache.put("https://fill/" + key, new Response(block));
       },
       localStorage: (key) => real.localStorage.setItem(key, block),
     };

     const kept = {};
     for (const [store, fill] of Object.entries(fills)) {
       kept[store] = 0;
       for (let key = 0; key < 5; key++) {
         try { await fill(String(key)); kept[store]++; } catch {}
       }
     }
     return { body: JSON.stringify(kept) };`,
    REQUEST,
  );

  assertEquals(response?.body, '{"caches":0,"localStorage":0}');
});
