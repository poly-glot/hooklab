import { assertEquals } from "@std/assert";
import { app } from "../../main.ts";
import { withFakeBackend } from "../../testing/fake-backend.ts";

const IMPORT_BUILTIN = `const builtin = (name) =>
  Function("name", "return imp" + "ort('node:' + name)")(name);`;

const HOSTILE_SCRIPTS: [string, string, number][] = [
  [
    "exits through a node builtin",
    `${IMPORT_BUILTIN} (await builtin("process")).default.reallyExit(0);`,
    500,
  ],
  [
    "aborts through a node builtin",
    `${IMPORT_BUILTIN} (await builtin("process")).default.abort();`,
    500,
  ],
  ["loops for ever", "while (true) {}", 500],
  [
    "fills the heap",
    "const kept = []; while (true) kept.push(new Array(1e5).fill(Math.random()));",
    500,
  ],
  [
    "starts another program",
    `${IMPORT_BUILTIN} (await builtin("child_process")).spawnSync("ls").error
       ? (() => { throw new Error("refused"); })()
       : null;`,
    500,
  ],
  [
    "starts a Worker that loops after the reply",
    `const real = Function("return this")();
     new real.Worker("data:text/javascript,while(true){}", { type: "module" });
     return { status: 202 };`,
    202,
  ],
];

for (const [action, script, expectedStatus] of HOSTILE_SCRIPTS) {
  Deno.test(`the server answers during and after a script that ${action}`, async () => {
    await withFakeBackend({
      "users/owner": { isAnonymous: false },
      "endpoints/hostile": { userId: "owner", isActive: true, script },
      "endpoints/healthy": {
        userId: "owner",
        isActive: true,
        script: "return { status: 201 };",
      },
    }, async () => {
      const hostile = app.request("/w/hostile");
      const during = await app.request("/w/healthy");
      const { status } = await hostile;
      const after = await app.request("/w/healthy");

      assertEquals([during.status, status, after.status], [
        201,
        expectedStatus,
        201,
      ]);
    });
  });
}
