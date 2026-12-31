import { assertEquals } from "@std/assert";
import { MAX_CONCURRENT_SCRIPTS } from "../../config.ts";
import { app } from "../../main.ts";
import { runScript } from "../../services/script-runner.ts";
import { withFakeBackend } from "../../testing/fake-backend.ts";

const REQUEST = { method: "GET", headers: {}, query: {}, body: "", url: "" };

Deno.test("a webhook is told to retry when every script slot is taken", async () => {
  await withFakeBackend({
    "users/owner": { isAnonymous: false },
    "endpoints/busy": {
      userId: "owner",
      isActive: true,
      script: "return { status: 200 };",
    },
  }, async (backend) => {
    const running = Array.from(
      { length: MAX_CONCURRENT_SCRIPTS },
      () =>
        runScript(
          "await new Promise((resolve) => setTimeout(resolve, 300)); return {};",
          REQUEST,
        ),
    );
    const response = await app.request("/w/busy");

    assertEquals(response.status, 503);
    assertEquals(response.headers.get("retry-after"), "2");
    assertEquals(await response.json(), {
      error: "Too many scripts are running. Try again in a moment.",
    });
    await Promise.all(running);

    const logged = [...backend.documents].filter(([path]) =>
      path.startsWith("executions/")
    );
    assertEquals(logged.map(([, { responseStatus }]) => responseStatus), [503]);
  });
});
