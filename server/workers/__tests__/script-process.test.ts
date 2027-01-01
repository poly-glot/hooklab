import { assertEquals } from "@std/assert";
import { runScript } from "../../services/script-runner.ts";

const TEST_REQUEST = {
  method: "POST",
  headers: {},
  query: {},
  body: "",
  url: "http://test",
};

async function readJsonReply(script: string): Promise<unknown> {
  const { response } = await runScript(script, TEST_REQUEST);
  return JSON.parse(response?.body ?? "null");
}

Deno.test("script process: Deno and fetch are hidden from a script", async () => {
  assertEquals(
    await readJsonReply(
      "return { body: JSON.stringify([typeof Deno, typeof fetch]) };",
    ),
    ["undefined", "undefined"],
  );
});

Deno.test("script process: a script that reaches the real global is denied every permission", async () => {
  const outcome = await readJsonReply(`
    const real = Function("return this")();
    const load = Function("name", "return imp" + "ort(name)");
    const attempts = {
      env: () => real.Deno.env.get("HOME"),
      ffi: () => real.Deno.dlopen("libc.so", {}),
      net: () => real.fetch("https://example.com"),
      read: () => real.Deno.readTextFile("/etc/hosts"),
      run: () => new real.Deno.Command("ls").outputSync(),
      sys: () => real.Deno.hostname(),
      write: () => real.Deno.writeTextFile("hooklab-script-probe", "x"),
      remoteModule: () => load("https://deno.land/std/version.ts"),
      packageModule: () => load("npm:left-pad"),
    };

    const outcome = {};
    for (const [name, attempt] of Object.entries(attempts)) {
      try {
        await attempt();
        outcome[name] = "allowed";
      } catch (error) {
        outcome[name] = error.name;
      }
    }

    return { body: JSON.stringify(outcome) };
  `);

  assertEquals(outcome, {
    env: "NotCapable",
    ffi: "NotCapable",
    net: "NotCapable",
    read: "NotCapable",
    run: "NotCapable",
    sys: "NotCapable",
    write: "NotCapable",
    remoteModule: "TypeError",
    packageModule: "TypeError",
  });
});

Deno.test("script process: safe built-in objects are available", async () => {
  assertEquals(
    await readJsonReply(
      "return { body: JSON.stringify([typeof JSON, typeof Math, typeof Date, typeof Array, typeof Object]) };",
    ),
    ["object", "object", "function", "function", "function"],
  );
});

Deno.test("script process: console output does not disturb the reply", async () => {
  assertEquals(
    await readJsonReply(
      `console.log("noise"); console.error("noise"); return { body: "[1]" };`,
    ),
    [1],
  );
});

Deno.test("script process: a script that waits is stopped by the 5-second timer", async () => {
  const result = await runScript("await new Promise(() => {});", TEST_REQUEST);

  assertEquals(result, {
    success: false,
    error: "Script execution timed out (5s)",
  });
});

Deno.test("script process: a script answers when the platform refuses the memory setting", async () => {
  const process = new Deno.Command(
    new URL("run-script-refused.sh", import.meta.url),
    {
      clearEnv: true,
      env: {
        DENO_LIBRARY_PATH: Deno.env.get("LD_LIBRARY_PATH") ?? "",
        PATH: Deno.env.get("PATH") ?? "",
      },
      stderr: "null",
      stdin: "piped",
      stdout: "piped",
    },
  ).spawn();
  const input = { script: "return { status: 201 };", request: TEST_REQUEST };
  await new Blob([JSON.stringify(input)]).stream().pipeTo(process.stdin);

  const { stdout } = await process.output();
  const reply = JSON.parse(new TextDecoder().decode(stdout) || "null");

  assertEquals(reply?.response?.status, 201);
});
