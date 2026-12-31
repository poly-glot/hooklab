import { assertEquals } from "@std/assert";
import { app } from "../../main.ts";
import { withFakeBackend } from "../../testing/fake-backend.ts";

const OWNER = { isAnonymous: false };

function scriptedEndpoint(script: string) {
  return { userId: "owner", isActive: true, script };
}

function assertSandboxed(response: Response): void {
  assertEquals(response.headers.get("content-security-policy"), "sandbox");
  assertEquals(response.headers.get("x-content-type-options"), "nosniff");
  assertEquals(response.headers.get("set-cookie"), null);
}

Deno.test("a script's HTML reply is sandboxed whatever headers it sets", async () => {
  await withFakeBackend({
    "users/owner": OWNER,
    "endpoints/html": scriptedEndpoint(`return {
      status: 200,
      headers: {
        "Content-Type": "text/html",
        "Content-Security-Policy": "default-src *",
        "X-Content-Type-Options": "off",
        "Set-Cookie": "session=1",
        "Clear-Site-Data": '"*"',
        "Service-Worker-Allowed": "/",
      },
      body: "<h1>Hello</h1>",
    };`),
  }, async () => {
    const response = await app.request("/w/html");

    assertSandboxed(response);
    assertEquals(response.headers.get("content-type"), "text/html");
    assertEquals(response.headers.get("clear-site-data"), null);
    assertEquals(response.headers.get("service-worker-allowed"), null);
    assertEquals(await response.text(), "<h1>Hello</h1>");
  });
});

Deno.test("a stored default HTML reply is sandboxed", async () => {
  await withFakeBackend({
    "users/owner": OWNER,
    "endpoints/default": {
      userId: "owner",
      isActive: true,
      script: "",
      defaultContentType: "text/html",
      defaultBody: "<h1>Default</h1>",
    },
  }, async () => {
    const response = await app.request("/w/default");

    assertSandboxed(response);
    assertEquals(await response.text(), "<h1>Default</h1>");
  });
});

Deno.test("an unknown webhook address is sandboxed too", async () => {
  await withFakeBackend({}, async () => {
    const response = await app.request("/w/missing");

    assertEquals(response.status, 404);
    assertSandboxed(response);
    await response.body?.cancel();
  });
});
