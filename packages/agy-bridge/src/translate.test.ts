import assert from "node:assert/strict";
import test from "node:test";
import {
  DirectStreamTranslator,
  openAIMessagesToGemini,
  openAIToolsToGemini,
} from "./translate.js";

test("translation preserves thought signatures and distinct tool-call names", () => {
  const parts = [
    { thoughtSignature: "signed-turn" },
    { functionCall: { name: "workspace_diff", args: { path: "src" } } },
    { functionCall: { name: "qwen_verify", args: { commands: ["npm test"] } } },
  ];
  const result = openAIMessagesToGemini(
    [
      { role: "system", content: "You are the architect." },
      { role: "user", content: "Inspect the repo" },
      {
        role: "assistant",
        tool_calls: [
          { id: "call-one", type: "function", function: { name: "ignored", arguments: "{}" } },
          { id: "call-two", type: "function", function: { name: "ignored", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call-one", content: "{\"diff\":\"patch\"}" },
      { role: "tool", tool_call_id: "call-two", content: "all green" },
    ],
    {
      storedTurns: [
        {
          ids: ["call-one", "call-two"],
          names: { "call-one": "workspace_diff", "call-two": "qwen_verify" },
          parts,
        },
      ],
    }
  );

  assert.equal(result.systemInstruction?.parts[0]?.text, "You are the architect.");
  assert.equal(result.contents.length, 4);
  assert.deepEqual(result.contents[1], { role: "model", parts });
  assert.deepEqual(result.contents[2].parts[0], {
    functionResponse: { name: "workspace_diff", response: { diff: "patch" } },
  });
  assert.deepEqual(result.contents[3].parts[0], {
    functionResponse: { name: "qwen_verify", response: { result: "all green" } },
  });

  const declarations = openAIToolsToGemini([
    { type: "function", function: { name: "workspace_diff", description: "Read a diff" } },
  ]);
  assert.equal(declarations?.[0]?.functionDeclarations[0]?.name, "workspace_diff");
});

test("OpenCode JSON Schema tools are reduced to the Gemini Schema vocabulary", () => {
  const translated = openAIToolsToGemini([
    {
      type: "function",
      function: {
        name: "opencode_task",
        description: "Schema sent by OpenCode's built-in tools",
        parameters: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          $defs: {},
          type: "object",
          additionalProperties: false,
          properties: {
            retries: { type: "integer", exclusiveMinimum: 0, exclusiveMaximum: 10, default: 2 },
            prompt: { type: ["string", "null"], minLength: 1 },
            labels: {
              type: "array",
              uniqueItems: true,
              items: { type: "object", additionalProperties: { type: "string" } },
            },
            strategy: { const: "auto" },
            choice: { oneOf: [{ type: "string" }, { type: "number" }] },
          },
          required: ["retries", 42],
        },
      },
    },
  ]);

  const parameters = translated?.[0]?.functionDeclarations[0]?.parameters as any;
  assert.equal(parameters.properties.retries.exclusiveMinimum, undefined);
  assert.equal(parameters.properties.retries.exclusiveMaximum, undefined);
  assert.equal(parameters.properties.retries.default, 2);
  assert.deepEqual(parameters.properties.prompt, { type: "string", nullable: true, minLength: 1 });
  assert.deepEqual(parameters.properties.strategy, { enum: ["auto"] });
  assert.deepEqual(parameters.properties.choice, { anyOf: [{ type: "string" }, { type: "number" }] });
  assert.deepEqual(parameters.required, ["retries"]);
  assert.doesNotMatch(
    JSON.stringify(translated),
    /"(\$schema|\$defs|exclusiveMinimum|exclusiveMaximum|additionalProperties|uniqueItems)"/
  );
});

test("stream translator emits reasoning, text, functions, finish reason, and usage", () => {
  const translator = new DirectStreamTranslator({ id: "chatcmpl-test", created: 1, model: "fixture-model" });
  const chunks = translator.pushFrame({
    response: {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { thought: true, text: "Reasoning" },
              { text: "Visible" },
              { thoughtSignature: "signed" },
              {
                thoughtSignature: "signed-function-call",
                functionCall: { name: "workspace_diff", args: { path: "." } },
              },
            ] as any,
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 },
    },
  });

  assert.equal(chunks[0]?.choices[0]?.delta.reasoning_content, "Reasoning");
  assert.equal(chunks[1]?.choices[0]?.delta.content, "Visible");
  const call = translator.toolCalls[0];
  assert.ok(call);
  assert.equal(chunks[2]?.choices[0]?.delta.tool_calls?.[0]?.id, call.id);
  assert.equal(translator.getFinishReason(), "tool_calls");
  assert.deepEqual(translator.completionBody().usage, {
    prompt_tokens: 12,
    completion_tokens: 4,
    total_tokens: 16,
  });
});
