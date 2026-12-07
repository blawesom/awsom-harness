import type {
  GeminiContent,
  GeminiFunctionDeclaration,
  GeminiGenerateContentRequest,
  GeminiPart,
  V1InternalFrame,
} from "./cloud-code.js";

// ---------------------------------------------------------------------------
// OpenAI-compatible request/response types (subset the bridge accepts).
// ---------------------------------------------------------------------------

export interface OpenAIToolCall {
  id?: string;
  type?: string;
  index?: number;
  function: { name: string; arguments?: string };
}

export interface OpenAIChatMessage {
  role: string;
  content?: string | null | Array<{ type?: string; text?: string; image_url?: { url?: string } }>;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  [k: string]: unknown;
}

export interface OpenAITool {
  type?: string;
  function?: { name: string; description?: string; parameters?: Record<string, unknown> };
}

export interface OpenAIChatRequest {
  model?: string;
  messages?: OpenAIChatMessage[];
  tools?: OpenAITool[];
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stream?: boolean;
  [k: string]: unknown;
}

/** A stored completed model turn keyed by the tool-call ids the bridge emitted. */
export interface StoredModelTurn {
  ids: string[];
  /** OpenAI tool-call id -> Gemini function declaration name. */
  names: Record<string, string>;
  /** Original Gemini model parts for the turn (includes thoughtSignature). */
  parts: GeminiPart[];
}

export interface GeminiTranslation {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: GeminiContent[];
  tools?: Array<{ functionDeclarations: GeminiFunctionDeclaration[] }>;
  generationConfig?: GeminiGenerateContentRequest["generationConfig"];
}

function extractText(content: OpenAIChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (p && typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

function extractImages(content: OpenAIChatMessage["content"]): Array<{ inlineData: { mimeType: string; data: string } }> {
  if (!Array.isArray(content)) return [];
  const out: Array<{ inlineData: { mimeType: string; data: string } }> = [];
  for (const part of content) {
    const url = part?.image_url?.url;
    if (typeof url !== "string" || !url.startsWith("data:")) continue;
    const m = url.match(/^data:([^;,]+);base64,(.*)$/s);
    if (!m) continue;
    out.push({ inlineData: { mimeType: m[1], data: m[2] } });
  }
  return out;
}

function parseArgs(raw?: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : { value: parsed };
  } catch {
    return { value: raw };
  }
}

/** OpenAI `tools[]` → Gemini `tools[].functionDeclarations`. */
export function openAIToolsToGemini(tools: OpenAITool[] | undefined): GeminiTranslation["tools"] {
  if (!tools || tools.length === 0) return undefined;
  const declarations: GeminiFunctionDeclaration[] = [];
  for (const tool of tools) {
    if (tool.type && tool.type !== "function") continue;
    if (!tool.function?.name) continue;
    const parameters = sanitizeGeminiToolSchema(tool.function.parameters);
    declarations.push({
      name: tool.function.name,
      description: tool.function.description,
      ...(parameters ? { parameters } : {}),
    });
  }
  return declarations.length > 0 ? [{ functionDeclarations: declarations }] : undefined;
}

/**
 * OpenCode tools use JSON Schema (often newer than draft-07), while Gemini
 * function declarations accept only its smaller Schema vocabulary and reject
 * unknown fields with HTTP 400. Keep the supported subset recursively instead
 * of forwarding OpenCode/Zod's schema verbatim (e.g. `exclusiveMinimum`,
 * `additionalProperties`, `$schema`, and `$defs` are not valid Gemini fields).
 */
function sanitizeGeminiToolSchema(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  // Gemini expects a single Type. JSON Schema's `type: [T, "null"]` maps to
  // `type: T, nullable: true`; more complex unions remain permissive.
  if (typeof source.type === "string") {
    out.type = source.type;
  } else if (Array.isArray(source.type)) {
    const types = source.type.filter((t): t is string => typeof t === "string" && t !== "null");
    if (types.length === 1) out.type = types[0];
    if (source.type.includes("null")) out.nullable = true;
  }

  // `const` and `oneOf` have no Gemini Schema fields; retain their useful
  // intent where a direct equivalent exists.
  if (!Array.isArray(source.enum) && typeof source.const === "string") out.enum = [source.const];
  const union = Array.isArray(source.anyOf) ? source.anyOf : Array.isArray(source.oneOf) ? source.oneOf : undefined;
  if (union) out.anyOf = union.map((entry) => sanitizeGeminiToolSchema(entry) ?? {});

  for (const key of [
    "default",
    "description",
    "example",
    "format",
    "maximum",
    "maxItems",
    "maxLength",
    "maxProperties",
    "minimum",
    "minItems",
    "minLength",
    "minProperties",
    "nullable",
    "pattern",
    "title",
  ] as const) {
    if (source[key] !== undefined) out[key] = source[key];
  }

  if (Array.isArray(source.enum)) out.enum = source.enum.filter((entry) => typeof entry === "string");
  if (source.items !== undefined) out.items = sanitizeGeminiToolSchema(source.items) ?? {};
  if (typeof source.properties === "object" && source.properties !== null && !Array.isArray(source.properties)) {
    out.properties = Object.fromEntries(
      Object.entries(source.properties).map(([name, schema]) => [name, sanitizeGeminiToolSchema(schema) ?? {}])
    );
  }
  for (const key of ["required", "propertyOrdering"] as const) {
    const entries = source[key];
    if (Array.isArray(entries)) out[key] = entries.filter((entry) => typeof entry === "string");
  }

  return out;
}

/**
 * Translates an OpenAI chat.completions conversation into Gemini `contents`.
 *
 * When `storedTurns` is provided (the bridge's session memory), assistant
 * messages whose tool_call ids were emitted by this bridge are restored from
 * the original Gemini model parts, preserving `thoughtSignature` round-trips
 * required by Gemini 3+ multi-turn function calling.
 */
export function openAIMessagesToGemini(
  messages: OpenAIChatMessage[],
  options: {
    storedTurns?: StoredModelTurn[];
    generationConfig?: GeminiGenerateContentRequest["generationConfig"];
  } = {}
): GeminiTranslation {
  const systemTexts: string[] = [];
  const contents: GeminiContent[] = [];

  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      const t = extractText(msg.content).trim();
      if (t) systemTexts.push(t);
      continue;
    }

    if (msg.role === "user") {
      const parts: GeminiPart[] = [];
      const images = extractImages(msg.content);
      for (const img of images) parts.push(img as unknown as GeminiPart);
      const text = extractText(msg.content);
      if (text) parts.push({ text });
      if (parts.length > 0) contents.push({ role: "user", parts });
      continue;
    }

    if (msg.role === "assistant") {
      const toolCalls = msg.tool_calls ?? [];
      const ids = toolCalls.map((c) => c.id).filter((id): id is string => typeof id === "string");
      const stored = ids.length > 0 ? options.storedTurns?.find((t) => t.ids.some((id) => ids.includes(id))) : undefined;

      if (stored) {
        // Restore the exact original parts once (thoughtSignature included).
        contents.push({ role: "model", parts: stored.parts });
        continue;
      }

      const parts: GeminiPart[] = [];
      const text = extractText(msg.content);
      if (text) parts.push({ text });
      for (const call of toolCalls) {
        if (!call.function?.name) continue;
        parts.push({ functionCall: { name: call.function.name, args: parseArgs(call.function.arguments) } });
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
      continue;
    }

    if (msg.role === "tool") {
      const name = findToolCallName(options.storedTurns, msg.tool_call_id) ?? "tool_result";
      const raw = extractText(msg.content);
      let response: Record<string, unknown>;
      try {
        const parsed = JSON.parse(raw) as unknown;
        response = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : { result: parsed };
      } catch {
        response = { result: raw };
      }
      contents.push({
        role: "user",
        parts: [{ functionResponse: { name, response } }],
      });
      continue;
    }
  }

  const translation: GeminiTranslation = { contents };
  if (systemTexts.length > 0) {
    translation.systemInstruction = { parts: systemTexts.map((text) => ({ text })) };
  }
  if (options.generationConfig) translation.generationConfig = options.generationConfig;
  return translation;
}

function findToolCallName(turns: StoredModelTurn[] | undefined, id: string | undefined): string | undefined {
  if (!id || !turns) return undefined;
  for (const turn of turns) {
    if (!turn.ids.includes(id)) continue;
    const storedName = turn.names?.[id];
    if (storedName) return storedName;
    const part = turn.parts.find((p) => "functionCall" in p && p.functionCall);
    if (part && "functionCall" in part && part.functionCall) return part.functionCall.name;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Streaming translation: v1internal SSE frames -> OpenAI chat.completion chunks.
// ---------------------------------------------------------------------------

export interface OpenAIStreamChunk {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices: Array<{
    index: number;
    delta: {
      role?: string;
      content?: string;
      reasoning_content?: string;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: string | null;
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

const FINISH_REASON_MAP: Record<string, string> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
  PROHIBITED_CONTENT: "content_filter",
  BLOCKLIST: "content_filter",
  SPII: "content_filter",
  MALFORMED_FUNCTION_CALL: "tool_calls",
};

function mapFinishReason(reason: string | undefined, sawToolCalls: boolean): string {
  if (sawToolCalls) return "tool_calls";
  if (!reason) return "stop";
  return FINISH_REASON_MAP[reason] ?? "stop";
}

/**
 * Incremental translator from Cloud Code SSE frames to OpenAI stream chunks.
 * Collects raw model parts (for signature-safe session replay) and usage.
 */
export class DirectStreamTranslator {
  private sawToolCalls = false;
  private finishReason: string | undefined;
  private emittedText = false;
  private emittedThought = false;
  private readonly usage = { promptTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0 };
  readonly modelParts: GeminiPart[] = [];
  readonly toolCalls: Array<{ id: string; name: string; args?: Record<string, unknown> }> = [];
  private readonly thoughtSignatures: string[] = [];
  text = "";

  constructor(
    private readonly chunkMeta: { id: string; created: number; model: string }
  ) {}

  getUsage() {
    return { ...this.usage };
  }

  getFinishReason(): string {
    return mapFinishReason(this.finishReason, this.sawToolCalls);
  }

  private chunk(delta: OpenAIStreamChunk["choices"][0]["delta"], finish: string | null): OpenAIStreamChunk {
    return {
      id: this.chunkMeta.id,
      object: "chat.completion.chunk",
      created: this.chunkMeta.created,
      model: this.chunkMeta.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    };
  }

  /** Feeds one SSE frame; returns OpenAI chunks to emit downstream. */
  pushFrame(frame: V1InternalFrame): OpenAIStreamChunk[] {
    const chunks: OpenAIStreamChunk[] = [];
    const resp = frame.response;
    if (!resp) return chunks;

    const candidate = resp.candidates?.[0];
    if (candidate?.finishReason) this.finishReason = candidate.finishReason;

    const u = resp.usageMetadata;
    if (u) {
      this.usage.promptTokens = Math.max(this.usage.promptTokens, u.promptTokenCount ?? 0);
      this.usage.outputTokens = Math.max(this.usage.outputTokens, u.candidatesTokenCount ?? 0);
      this.usage.thinkingTokens = Math.max(this.usage.thinkingTokens, u.thoughtsTokenCount ?? 0);
      this.usage.cacheReadTokens = Math.max(this.usage.cacheReadTokens, u.cachedContentTokenCount ?? 0);
    }

    for (const part of candidate?.content?.parts ?? []) {
      this.modelParts.push(part);
      if ("thoughtSignature" in part && typeof part.thoughtSignature === "string") {
        this.thoughtSignatures.push(part.thoughtSignature);
        // Do not continue: live Gemini can attach thoughtSignature and
        // functionCall (or text) to the SAME part.
      }
      if ("functionCall" in part && part.functionCall) {
        this.sawToolCalls = true;
        const id = `call_${part.functionCall.name.slice(0, 24)}_${Math.random().toString(36).slice(2, 10)}`;
        this.toolCalls.push({ id, name: part.functionCall.name, args: part.functionCall.args });
        chunks.push(
          this.chunk(
            {
              tool_calls: [
                {
                  index: this.toolCalls.length - 1,
                  id,
                  type: "function",
                  function: {
                    name: part.functionCall.name,
                    arguments: JSON.stringify(part.functionCall.args ?? {}),
                  },
                },
              ],
            },
            null
          )
        );
        continue;
      }
      if ("text" in part && typeof part.text === "string" && part.text.length > 0) {
        if ((part as { thought?: boolean }).thought) {
          if (!this.emittedThought) {
            this.emittedThought = true;
            chunks.push(this.chunk({ reasoning_content: part.text }, null));
          } else {
            chunks.push(this.chunk({ reasoning_content: part.text }, null));
          }
        } else {
          this.emittedText = true;
          this.text += part.text;
          chunks.push(this.chunk({ content: part.text }, null));
        }
      }
    }
    return chunks;
  }

  /** Final chunk with finish_reason + usage. */
  finalChunk(): OpenAIStreamChunk {
    return {
      ...this.chunk({}, this.getFinishReason()),
      usage: {
        prompt_tokens: this.usage.promptTokens,
        completion_tokens: this.usage.outputTokens,
        total_tokens: this.usage.promptTokens + this.usage.outputTokens,
      },
    };
  }

  /** Non-streaming chat.completion body. */
  completionBody(): Record<string, unknown> {
    const message: Record<string, unknown> = { role: "assistant", content: this.text || null };
    if (this.sawToolCalls) {
      message.tool_calls = this.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
      }));
    }
    return {
      id: this.chunkMeta.id,
      object: "chat.completion",
      created: this.chunkMeta.created,
      model: this.chunkMeta.model,
      choices: [{ index: 0, message, finish_reason: this.getFinishReason() }],
      usage: {
        prompt_tokens: this.usage.promptTokens,
        completion_tokens: this.usage.outputTokens,
        total_tokens: this.usage.promptTokens + this.usage.outputTokens,
      },
    };
  }
}

/** Trims Gemini contents to a limit without orphaning function call/response pairs. */
export function trimContents(contents: GeminiContent[], limit: number): GeminiContent[] {
  let trimmed = contents.slice(-limit);
  // Drop leading entries until we start on a user turn with no dangling responses.
  while (
    trimmed.length > 0 &&
    trimmed[0].parts.some((p) => "functionResponse" in p)
  ) {
    trimmed = trimmed.slice(1);
  }
  return trimmed;
}
