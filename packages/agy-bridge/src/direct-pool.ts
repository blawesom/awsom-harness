import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveStateDir, type AwsomConfig, type SessionStore, type UsageCounters } from "@awsom/core";
import { CloudCodeClient, type GeminiContent, type GeminiPart } from "./cloud-code.js";
import { ARCHITECT_PREAMBLE } from "./agy-stream.js";
import {
  DirectStreamTranslator,
  openAIMessagesToGemini,
  openAIToolsToGemini,
  trimContents,
  type OpenAIChatRequest,
  type OpenAIStreamChunk,
  type StoredModelTurn,
} from "./translate.js";

/** Per-OpenCode-session Gemini-side conversation state (persisted to disk). */
export interface DirectSessionState {
  model: string;
  /** Canonical Gemini contents mirrored from the latest full request + response. */
  contents: GeminiContent[];
  /** Completed model turns keyed by emitted tool-call ids (thoughtSignature-safe replay). */
  turns: StoredModelTurn[];
  updatedAt: string;
}

interface DirectSessionFile {
  version: 1;
  sessions: Record<string, DirectSessionState>;
}

const MAX_STORED_TURNS = 32;

/** File-backed store for direct-backend session state (bridge-restart safe). */
export class DirectSessionStore {
  readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(resolveStateDir(), "direct-sessions.json");
  }

  private readAll(): DirectSessionFile {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<DirectSessionFile>;
      if (parsed && typeof parsed.sessions === "object" && parsed.sessions !== null) {
        return { version: 1, sessions: parsed.sessions as Record<string, DirectSessionState> };
      }
    } catch {
      // missing or corrupt file is fine
    }
    return { version: 1, sessions: {} };
  }

  private writeAll(data: DirectSessionFile): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  get(ocSessionId: string): DirectSessionState | undefined {
    return this.readAll().sessions[ocSessionId];
  }

  upsert(ocSessionId: string, state: DirectSessionState): void {
    const data = this.readAll();
    data.sessions[ocSessionId] = { ...state, updatedAt: new Date().toISOString() };
    this.writeAll(data);
  }
}

export interface DirectChatResult {
  text: string;
  finishReason: string;
  toolCalls: DirectStreamTranslator["toolCalls"];
  usage: { promptTokens: number; outputTokens: number; thinkingTokens: number; cacheReadTokens: number };
  completionBody: Record<string, unknown>;
}

export interface DirectTurnResultCompat {
  conversationId?: string;
  response: string;
  status: string;
  usageDelta: UsageCounters;
  cumulativeUsage: UsageCounters;
  error?: string;
}

/**
 * Native replacement for `AgyProcessPool`: keeps per-OpenCode-session Gemini
 * conversation state (including `thoughtSignature` round-trips for tool
 * calling) and talks directly to Cloud Code `v1internal` endpoints using the
 * `agy` OAuth token. No `agy` subprocess is spawned.
 */
export class DirectArchitectPool {
  readonly client: CloudCodeClient;
  private readonly store: DirectSessionStore;
  private inFlight = 0;

  constructor(
    private readonly config: AwsomConfig,
    private readonly sessionStore: SessionStore,
    options: { client?: CloudCodeClient; sessionFile?: string } = {}
  ) {
    this.client = options.client ?? new CloudCodeClient(config);
    this.store = new DirectSessionStore(options.sessionFile);
  }

  activeCount(): number {
    return this.inFlight;
  }

  shutdown(): void {
    // Nothing to kill — stateless HTTP with persisted session state.
  }

  private getState(ocSessionId: string): DirectSessionState {
    return (
      this.store.get(ocSessionId) ?? {
        model: this.config.architect.model,
        contents: [],
        turns: [],
        updatedAt: new Date().toISOString(),
      }
    );
  }

  private persistTurn(ocSessionId: string, state: DirectSessionState, modelParts: GeminiPart[]): DirectSessionState {
    const next: DirectSessionState = {
      model: state.model,
      contents: trimContents([...state.contents, { role: "model", parts: modelParts }], this.config.architect.historyLimit),
      turns: state.turns,
      updatedAt: new Date().toISOString(),
    };
    this.store.upsert(ocSessionId, next);
    return next;
  }

  private rememberToolCalls(state: DirectSessionState, translator: DirectStreamTranslator): void {
    if (translator.toolCalls.length === 0) return;
    state.turns.push({
      ids: translator.toolCalls.map((c) => c.id),
      names: Object.fromEntries(translator.toolCalls.map((c) => [c.id, c.name])),
      parts: translator.modelParts,
    });
    if (state.turns.length > MAX_STORED_TURNS) state.turns = state.turns.slice(-MAX_STORED_TURNS);
  }

  /**
   * OpenAI chat.completions against Cloud Code directly. Streams OpenAI
   * chunks through `onChunk` when provided; always resolves with the final
   * result.
   */
  async chat(params: {
    ocSessionId: string;
    cwd: string;
    request: OpenAIChatRequest;
    onChunk?: (chunk: OpenAIStreamChunk) => void;
    signal?: AbortSignal;
  }): Promise<DirectChatResult> {
    const request = params.request;
    const requestedModel =
      (typeof request.model === "string" ? request.model : this.config.architect.model).replace(/^antigravity\//, "") ||
      this.config.architect.model;
    const model = await this.client.resolveModel(requestedModel);
    const messages = Array.isArray(request.messages) ? request.messages : [];
    if (messages.length === 0) throw new Error("messages[] is required");

    const state = this.getState(params.ocSessionId);
    const translation = openAIMessagesToGemini(messages, {
      storedTurns: state.turns,
      generationConfig: {
        ...(typeof request.temperature === "number" ? { temperature: request.temperature } : {}),
        ...(typeof request.max_tokens === "number" ? { maxOutputTokens: request.max_tokens } : {}),
        ...(typeof request.top_p === "number" ? { topP: request.top_p } : {}),
      },
    });
    const tools = openAIToolsToGemini(request.tools);

    const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const translator = new DirectStreamTranslator({
      id: completionId,
      created: Math.floor(Date.now() / 1000),
      model,
    });

    const runStream = async (): Promise<DirectChatResult> => {
      this.inFlight += 1;
      try {
        state.model = model;
        state.contents = translation.contents; // canonicalize latest request

        params.onChunk?.({
          id: completionId,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
        });

        for await (const frame of this.client.streamGenerateContent({
          model,
          contents: translation.contents,
          systemInstruction: translation.systemInstruction,
          tools,
          generationConfig: translation.generationConfig,
          signal: params.signal,
        })) {
          for (const chunk of translator.pushFrame(frame)) {
            params.onChunk?.(chunk);
          }
        }
        const finalChunk = translator.finalChunk();
        params.onChunk?.(finalChunk);

        this.rememberToolCalls(state, translator);
        this.persistTurn(params.ocSessionId, state, translator.modelParts);

        const usage = translator.getUsage();
        this.sessionStore.recordArchitectTurn(params.ocSessionId, {
          cwd: params.cwd,
          architectModel: model,
          usageDelta: {
            inputTokens: usage.promptTokens,
            outputTokens: usage.outputTokens,
            thinkingTokens: usage.thinkingTokens,
            cacheReadTokens: usage.cacheReadTokens,
          },
        });

        return {
          text: translator.text,
          finishReason: translator.getFinishReason(),
          toolCalls: translator.toolCalls,
          usage,
          completionBody: translator.completionBody(),
        };
      } finally {
        this.inFlight -= 1;
      }
    };

    return runStream();
  }

  /**
   * Compatibility turn API for `/awsom/consult` and `/awsom/review`: appends
   * the prompt to the session's stored Gemini conversation (continuity) and
   * returns the plain-text response.
   */
  async sendTurn(params: {
    ocSessionId: string;
    cwd: string;
    prompt: string;
    model?: string;
    syncedHeadSha?: string;
    syncedDiffHash?: string;
  }): Promise<DirectTurnResultCompat> {
    const requestedModel = (params.model || this.config.architect.model).replace(/^antigravity\//, "");
    const model = await this.client.resolveModel(requestedModel);
    const state = this.getState(params.ocSessionId);

    const contents: GeminiContent[] = [...state.contents, { role: "user", parts: [{ text: params.prompt }] }];

    this.inFlight += 1;
    try {
      const result = await this.client.generateContent({
        model,
        contents,
        systemInstruction: { parts: [{ text: ARCHITECT_PREAMBLE }] },
      });

      state.model = model;
      state.contents = contents;
      const modelParts = modelPartsFromResult(result.raw);
      this.persistTurn(params.ocSessionId, state, modelParts);

      const usageDelta: UsageCounters = {
        inputTokens: result.usage.promptTokens,
        outputTokens: result.usage.outputTokens,
        thinkingTokens: result.usage.thinkingTokens,
        cacheReadTokens: result.usage.cacheReadTokens,
      };
      this.sessionStore.recordArchitectTurn(params.ocSessionId, {
        cwd: params.cwd,
        architectModel: model,
        usageDelta,
        syncedHeadSha: params.syncedHeadSha,
        syncedDiffHash: params.syncedDiffHash,
      });

      const cumulative = this.sessionStore.get(params.ocSessionId)?.usage ?? usageDelta;
      return {
        conversationId: result.raw.find((f) => f.response?.responseId)?.response?.responseId,
        response: result.text,
        status: "SUCCESS",
        usageDelta,
        cumulativeUsage: cumulative,
      };
    } finally {
      this.inFlight -= 1;
    }
  }
}

function modelPartsFromResult(raw: Array<{ response?: { candidates?: Array<{ content?: { parts?: GeminiPart[] } }> } }>): GeminiPart[] {
  const parts: GeminiPart[] = [];
  for (const frame of raw) {
    for (const p of frame.response?.candidates?.[0]?.content?.parts ?? []) {
      parts.push(p);
    }
  }
  return parts;
}
