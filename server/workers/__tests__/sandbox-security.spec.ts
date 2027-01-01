/**
 * Security tests for Deno Worker sandbox
 *
 * These tests verify that Deno's permission model properly isolates
 * user scripts and prevents access to dangerous APIs.
 */

import { assertEquals } from "@std/assert";

const SANDBOX_PERMISSIONS = {
  net: false,
  read: false,
  write: false,
  env: false,
  run: false,
  ffi: false,
  sys: false,
};

const TEST_REQUEST = {
  method: "POST",
  headers: {},
  query: {},
  body: "",
  url: "http://test",
};

// deno-lint-ignore no-explicit-any
function runInSandbox(script: string): Promise<any> {
  const worker = new Worker(
    new URL("../sandbox.worker.ts", import.meta.url).href,
    {
      type: "module",
      // @ts-ignore: Deno-specific worker options
      deno: { permissions: SANDBOX_PERMISSIONS },
    },
  );

  return new Promise((resolve) => {
    worker.onmessage = (e) => {
      worker.terminate();
      resolve(JSON.parse(e.data));
    };
    worker.postMessage({ script, request: TEST_REQUEST });
  });
}

Deno.test("Worker Security - Deno namespace is undefined", async () => {
  const worker = new Worker(
    new URL("../sandbox.worker.ts", import.meta.url).href,
    {
      type: "module",
      // @ts-ignore: Deno-specific worker options
      deno: {
        permissions: {
          net: false,
          read: false,
          write: false,
          env: false,
          run: false,
          ffi: false,
          sys: false,
          hrtime: false,
        },
      },
    }
  );

  const result = await new Promise((resolve) => {
    worker.onmessage = (e) => {
      worker.terminate();
      resolve(JSON.parse(e.data));
    };

    worker.postMessage({
      script: `
        const denoType = typeof Deno;
        return {
          status: 200,
          body: JSON.stringify({ denoType })
        };
      `,
      request: {
        method: "POST",
        headers: {},
        query: {},
        body: "",
        url: "http://test",
      },
    });
  });

  // @ts-ignore: result type
  const body = JSON.parse(result.response.body);
  assertEquals(body.denoType, "undefined", "Deno namespace should be undefined");
});

Deno.test("Worker Security - fetch is undefined", async () => {
  const worker = new Worker(
    new URL("../sandbox.worker.ts", import.meta.url).href,
    {
      type: "module",
      // @ts-ignore: Deno-specific worker options
      deno: {
        permissions: {
          net: false,
          read: false,
          write: false,
          env: false,
          run: false,
          ffi: false,
          sys: false,
          hrtime: false,
        },
      },
    }
  );

  const result = await new Promise((resolve) => {
    worker.onmessage = (e) => {
      worker.terminate();
      resolve(JSON.parse(e.data));
    };

    worker.postMessage({
      script: `
        const fetchType = typeof fetch;
        return {
          status: 200,
          body: JSON.stringify({ fetchType })
        };
      `,
      request: {
        method: "POST",
        headers: {},
        query: {},
        body: "",
        url: "http://test",
      },
    });
  });

  // @ts-ignore: result type
  const body = JSON.parse(result.response.body);
  assertEquals(body.fetchType, "undefined", "fetch should be undefined");
});

Deno.test("Worker Security - a script that reaches the real global is denied every permission", async () => {
  const result = await runInSandbox(`
    const real = Function('return this')();
    const attempts = {
      net: () => real.fetch('https://example.com'),
      read: () => real.Deno.readTextFile('/etc/hosts'),
      write: () => real.Deno.writeTextFile('/tmp/hooklab-sandbox-probe', 'x'),
      env: () => real.Deno.env.get('HOME'),
      run: () => new real.Deno.Command('ls').outputSync(),
      sys: () => real.Deno.hostname(),
    };

    const outcome = {};
    for (const [name, attempt] of Object.entries(attempts)) {
      try {
        await attempt();
        outcome[name] = 'allowed';
      } catch (error) {
        outcome[name] = error.name;
      }
    }

    return { status: 200, body: JSON.stringify(outcome) };
  `);

  assertEquals(JSON.parse(result.response.body), {
    net: "NotCapable",
    read: "NotCapable",
    write: "NotCapable",
    env: "NotCapable",
    run: "NotCapable",
    sys: "NotCapable",
  });
});

Deno.test("Worker Security - safe APIs are available", async () => {
  const worker = new Worker(
    new URL("../sandbox.worker.ts", import.meta.url).href,
    {
      type: "module",
      // @ts-ignore: Deno-specific worker options
      deno: {
        permissions: {
          net: false,
          read: false,
          write: false,
          env: false,
          run: false,
          ffi: false,
          sys: false,
          hrtime: false,
        },
      },
    }
  );

  const result = await new Promise((resolve) => {
    worker.onmessage = (e) => {
      worker.terminate();
      resolve(JSON.parse(e.data));
    };

    worker.postMessage({
      script: `
        return {
          status: 200,
          body: JSON.stringify({
            hasJSON: typeof JSON,
            hasMath: typeof Math,
            hasDate: typeof Date,
            hasArray: typeof Array,
            hasObject: typeof Object
          })
        };
      `,
      request: {
        method: "POST",
        headers: {},
        query: {},
        body: "",
        url: "http://test",
      },
    });
  });

  // @ts-ignore: result type
  const body = JSON.parse(result.response.body);
  assertEquals(body.hasJSON, "object");
  assertEquals(body.hasMath, "object");
  assertEquals(body.hasDate, "function");
  assertEquals(body.hasArray, "function");
  assertEquals(body.hasObject, "function");
});

Deno.test("Worker Security - a script that waits is stopped by the worker's 5-second timer", async () => {
  const result = await runInSandbox(`
    await new Promise(() => {});
    return { status: 200, body: "never" };
  `);

  assertEquals(result.success, false);
  assertEquals(result.error.includes("timed out"), true);
});

Deno.test("Worker Security - request object is frozen", async () => {
  const worker = new Worker(
    new URL("../sandbox.worker.ts", import.meta.url).href,
    {
      type: "module",
      // @ts-ignore: Deno-specific worker options
      deno: {
        permissions: {
          net: false,
          read: false,
          write: false,
          env: false,
          run: false,
          ffi: false,
          sys: false,
          hrtime: false,
        },
      },
    }
  );

  const result = await new Promise((resolve) => {
    worker.onmessage = (e) => {
      worker.terminate();
      resolve(JSON.parse(e.data));
    };

    worker.postMessage({
      script: `
        let canModify = false;
        try {
          request.method = "HACKED";
          canModify = true;
        } catch (e) {
          canModify = false;
        }
        return {
          status: 200,
          body: JSON.stringify({ canModify, actualMethod: request.method })
        };
      `,
      request: {
        method: "POST",
        headers: {},
        query: {},
        body: "",
        url: "http://test",
      },
    });
  });

  // @ts-ignore: result type
  const body = JSON.parse(result.response.body);
  assertEquals(body.canModify, false, "Request should be immutable");
  assertEquals(body.actualMethod, "POST", "Method should remain unchanged");
});

Deno.test("Worker Security - script size limit enforced (bytes)", async () => {
  const worker = new Worker(
    new URL("../sandbox.worker.ts", import.meta.url).href,
    {
      type: "module",
      // @ts-ignore: Deno-specific worker options
      deno: {
        permissions: {
          net: false,
          read: false,
          write: false,
          env: false,
          run: false,
          ffi: false,
          sys: false,
          hrtime: false,
        },
      },
    }
  );

  const result = await new Promise((resolve) => {
    worker.onmessage = (e) => {
      worker.terminate();
      resolve(JSON.parse(e.data));
    };

    // Create a script larger than 65KB
    const largeScript = "const x = 1;\n".repeat(10000);

    worker.postMessage({
      script: largeScript,
      request: {
        method: "POST",
        headers: {},
        query: {},
        body: "",
        url: "http://test",
      },
    });
  });

  // @ts-ignore: result type
  assertEquals(result.success, false);
  // @ts-ignore: result type
  assertEquals(result.error.includes("too large"), true);
});
