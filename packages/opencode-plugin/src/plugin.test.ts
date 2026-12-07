import assert from "node:assert/strict";
import test from "node:test";
import plugin from "./index.js";

interface MockOptions {
  backend?: "direct" | "agy";
}

function createMockCtx(options: MockOptions = {}) {
  const sessionHooks = new Map<string, (arg: any) => Promise<void>>();
  const disposers: string[] = [];
  const disallowed: string[] = [];
  const registeredTools: string[] = [];

  const ctx = {
    location: { directory: process.cwd() },
    options: {
      autoStartBridge: false,
      // Isolate this fixture from the developer's real global awsom config.
      config: {
        architect: { backend: options.backend ?? "direct", model: "gemini-4-neon-high" },
      },
    },
    agent: {
      async transform() {
        disallowed.push("agent.transform");
        return { dispose() {} };
      },
    },
    tool: {
      async transform(fn: (editor: any) => void) {
        fn({
          add(tool: { name: string }) {
            registeredTools.push(tool.name);
          },
        });
        return { dispose() { disposers.push("tools"); } };
      },
    },
    command: {
      async transform() {
        disallowed.push("command.transform");
        return { dispose() {} };
      },
    },
    session: {
      async hook(name: string, fn: (arg: any) => Promise<void>) {
        sessionHooks.set(name, fn);
        return { dispose() { disposers.push(name); } };
      },
      async synthetic() {},
    },
  };

  return { ctx, sessionHooks, disposers, disallowed, registeredTools };
}

test("awsom-harness shim only installs session hooks (agents/tools live in opencode.json)", async () => {
  const { ctx, sessionHooks, disposers, disallowed, registeredTools } = createMockCtx();

  const cleanup = await plugin.setup(ctx as any);

  assert.equal(plugin.id, "awsom-harness");
  assert.deepEqual(disallowed, []);
  assert.deepEqual([...sessionHooks.keys()].sort(), ["context", "model.request"]);
  assert.deepEqual(registeredTools.sort(), ["architect_consult", "architect_review"]);

  const modelReqHook = sessionHooks.get("model.request");
  assert.ok(modelReqHook);

  const agyReq = {
    sessionID: "ses_123",
    agent: "architect",
    kind: "primary",
    model: { providerID: "antigravity", id: "gemini-4-neon-high" },
    headers: {} as Record<string, string>,
  };
  await modelReqHook(agyReq);
  assert.equal(agyReq.headers["x-opencode-session-id"], "ses_123");
  assert.equal(agyReq.headers["x-opencode-directory"], process.cwd());
  assert.equal(agyReq.headers["x-opencode-agent"], "architect");

  const qwenReq = {
    sessionID: "ses_123",
    agent: "build",
    kind: "primary",
    model: { providerID: "litellm", id: "qwen" },
    headers: {} as Record<string, string>,
  };
  await modelReqHook(qwenReq);
  assert.equal(qwenReq.headers["x-opencode-session-id"], undefined);

  // Direct backend: OpenCode tool schemas must be preserved for delegation.
  const ctxHook = sessionHooks.get("context");
  assert.ok(ctxHook);
  const directCtx = {
    model: { providerID: "antigravity", id: "gemini-4-neon-high" },
    tools: { qwen_explore: { description: "explore", input: {} } },
  };
  await ctxHook(directCtx);
  assert.deepEqual(Object.keys(directCtx.tools), ["qwen_explore"]);

  if (typeof cleanup === "function") await cleanup();
  assert.deepEqual(disposers.sort(), ["context", "model.request", "tools"]);
});

test("legacy agy backend strips OpenCode tool schemas for antigravity requests", async () => {
  const { ctx, sessionHooks } = createMockCtx({ backend: "agy" });
  const cleanup = await plugin.setup(ctx as any);

  const ctxHook = sessionHooks.get("context");
  assert.ok(ctxHook);
  const agyCtx = {
    model: { providerID: "antigravity", id: "gemini-4-neon-high" },
    tools: { edit: { description: "edit", input: {} } },
  };
  await ctxHook(agyCtx);
  assert.deepEqual(agyCtx.tools, {});

  // Other providers are untouched even in legacy mode.
  const qwenCtx = {
    model: { providerID: "litellm", id: "qwen" },
    tools: { edit: { description: "edit", input: {} } },
  };
  await ctxHook(qwenCtx);
  assert.deepEqual(Object.keys(qwenCtx.tools), ["edit"]);

  if (typeof cleanup === "function") await cleanup();
});
