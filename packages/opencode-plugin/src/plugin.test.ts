import assert from "node:assert/strict";
import test from "node:test";
import plugin from "./index.js";

test("opencode-plugin defines awsom-harness and registers agent transforms, hooks, tools, and /awsom command", async () => {
  assert.equal(plugin.id, "awsom-harness");

  const updatedAgents = new Map<string, Record<string, unknown>>();
  const registeredTools: string[] = [];
  const registeredCommands: string[] = [];
  const sessionHooks = new Map<string, (arg: any) => Promise<void>>();

  const mockCtx = {
    location: { directory: process.cwd() },
    options: {
      autoStartBridge: false,
      // Isolate this fixture from the developer's real global awsom config.
      config: {
        architect: { backend: "agy", model: "gemini-4-neon-high" },
        workers: {
          coderModel: "litellm/qwen",
          exploreModel: "litellm/qwen",
          housekeepingModel: "litellm/qwen",
        },
      },
    },
    agent: {
      async transform(fn: (editor: any) => void) {
        const agents = new Map<string, Record<string, unknown>>([
          ["plan", { id: "plan", name: "Plan" }],
          ["build", { id: "build", name: "Build" }],
          ["explore", { id: "explore", name: "Explore" }],
          ["title", { id: "title", name: "Title" }],
          ["summary", { id: "summary", name: "Summary" }],
          ["compaction", { id: "compaction", name: "Compaction" }],
        ]);
        fn({
          get(id: string) {
            return agents.get(id);
          },
          update(id: string, cb: (a: Record<string, unknown>) => void) {
            const target = agents.get(id) ?? { id, name: id };
            cb(target);
            agents.set(id, target);
            updatedAgents.set(id, target);
          },
        });
        return { dispose() {} };
      },
    },
    session: {
      async hook(name: string, fn: (arg: any) => Promise<void>) {
        sessionHooks.set(name, fn);
        return { dispose() {} };
      },
      async synthetic() {},
    },
    tool: {
      async transform(fn: (editor: any) => void) {
        fn({
          add(tool: { name: string }) {
            registeredTools.push(tool.name);
          },
        });
        return { dispose() {} };
      },
    },
    command: {
      async transform(fn: (editor: any) => void) {
        fn({
          add(cmd: { name: string }) {
            registeredCommands.push(cmd.name);
          },
        });
        return { dispose() {} };
      },
    },
  };

  const cleanup = await plugin.setup(mockCtx as any);

  assert.equal(updatedAgents.has("architect"), false);
  assert.equal(updatedAgents.has("builder"), false);
  assert.equal(updatedAgents.get("plan")?.name, "Architect");
  assert.deepEqual(updatedAgents.get("plan")?.model, {
    providerID: "antigravity",
    id: "gemini-4-neon-high",
  });
  assert.equal(updatedAgents.get("build")?.name, "Builder");
  assert.deepEqual(updatedAgents.get("build")?.model, {
    providerID: "litellm",
    id: "qwen",
  });
  assert.deepEqual(updatedAgents.get("title")?.model, {
    providerID: "litellm",
    id: "qwen",
  });
  assert.deepEqual(updatedAgents.get("compaction")?.model, {
    providerID: "litellm",
    id: "qwen",
  });

  // Verify model.request hook injects headers ONLY for antigravity provider.
  const modelReqHook = sessionHooks.get("model.request");
  assert.ok(modelReqHook);
  const agyReq = {
    sessionID: "ses_123",
    agent: "plan",
    kind: "primary",
    model: { providerID: "antigravity", id: "gemini-4-neon-high" },
    headers: {} as Record<string, string>,
  };
  await modelReqHook(agyReq);
  assert.equal(agyReq.headers["x-opencode-session-id"], "ses_123");
  assert.equal(agyReq.headers["x-opencode-directory"], process.cwd());

  const qwenReq = {
    sessionID: "ses_123",
    agent: "build",
    kind: "primary",
    model: { providerID: "litellm", id: "qwen" },
    headers: {} as Record<string, string>,
  };
  await modelReqHook(qwenReq);
  assert.equal(qwenReq.headers["x-opencode-session-id"], undefined);

  // Verify context hook strips OpenCode tools ONLY for antigravity provider.
  const ctxHook = sessionHooks.get("context");
  assert.ok(ctxHook);
  const agyCtx = {
    model: { providerID: "antigravity", id: "gemini-4-neon-high" },
    tools: { edit: { description: "edit", input: {} } },
  };
  await ctxHook(agyCtx);
  assert.deepEqual(agyCtx.tools, {});

  assert.deepEqual(registeredTools.sort(), ["architect_consult", "architect_review", "awsom_status"]);
  assert.deepEqual(registeredCommands, ["awsom"]);

  if (typeof cleanup === "function") await cleanup();
});
