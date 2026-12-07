import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

export const EffortLevelSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type EffortLevel = z.infer<typeof EffortLevelSchema>;

export const ArchitectBackendSchema = z.enum(["direct", "agy"]);
export type ArchitectBackend = z.infer<typeof ArchitectBackendSchema>;

/**
 * Default path of the Antigravity CLI's OAuth token file (`agy login` output).
 * The direct backend reads and refreshes this token so the harness and the
 * `agy` CLI share one credential.
 */
export function defaultAgyTokenFile(): string {
  return process.env.AWSOM_AGY_TOKEN_FILE ||
    path.join(os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

export const ArchitectConfigSchema = z.object({
  /**
   * "direct" — call Google's Cloud Code `v1internal:*` Gemini endpoints natively
   *            using the `agy` OAuth token (no `agy` subprocess). Default.
   * "agy"    — legacy mode: drive the `agy` CLI via `--input-format stream-json`.
   */
  backend: ArchitectBackendSchema.default("direct"),
  agyBinary: z.string().default("agy"),
  model: z.string().default("gemini-4-neon-high"),
  effort: EffortLevelSchema.default("high"),
  bridgeHost: z.string().default("127.0.0.1"),
  bridgePort: z.number().int().min(1).max(65535).default(47821),
  denyDirectEdits: z.boolean().default(true),
  idleTimeoutMs: z.number().int().min(10_000).default(15 * 60 * 1000),
  turnTimeoutMs: z.number().int().min(5_000).default(10 * 60 * 1000),
  mcpTimeoutSeconds: z.number().int().min(30).default(600),
  /** Cloud Code `v1internal` chat/catalog base (consumer accounts use the daily channel). */
  baseUrl: z.string().url().default("https://daily-cloudcode-pa.googleapis.com"),
  /** Fallback base for chat on 429/5xx, and the base used for `loadCodeAssist`. */
  baseUrlFallback: z.string().url().default("https://cloudcode-pa.googleapis.com"),
  /** Path to the `agy` CLI OAuth token file shared with the direct backend. */
  tokenFile: z.string().default(() => defaultAgyTokenFile()),
  /** Google OAuth token endpoint used to refresh the `agy` credential. */
  oauthTokenUrl: z.string().url().default("https://oauth2.googleapis.com/token"),
  /**
   * OAuth client registration paired with the shared `agy` credential. These
   * values are installation secrets and deliberately have no repo defaults;
   * set them in local config or AWSOM_AGY_OAUTH_CLIENT_ID/SECRET.
   */
  oauthClientId: z.string().default(""),
  oauthClientSecret: z.string().default(""),
  /**
   * Full Antigravity CLI client identity. Besides the `antigravity` substring
   * required for auth, Cloud Code uses this to select the client model catalog:
   * generic UAs receive a reduced catalog without Gemini 4 Neon/Carbon.
   */
  userAgent: z
    .string()
    .default("antigravity/cli/1.5.25 (aidev_client; os_type=linux; arch=amd64; cl=1036773067; auth_method=consumer)"),
  /** Cloud Code project id; empty string = discover via `loadCodeAssist`. */
  project: z.string().default(""),
  /** Model catalog cache TTL (the `agy` CLI refreshes roughly every 6 minutes). */
  catalogTtlMs: z.number().int().min(10_000).default(6 * 60 * 1000),
  /** Max Gemini contents retained per OpenCode session for consult/review context. */
  historyLimit: z.number().int().min(8).max(512).default(64),
});

export const WorkersConfigSchema = z.object({
  driver: z.enum(["opencode", "direct"]).default("opencode"),
  opencodeBinary: z.string().default("opencode"),
  exploreModel: z.string().default("litellm/qwen"),
  coderModel: z.string().default("litellm/qwen"),
  verifyModel: z.string().default("litellm/qwen"),
  housekeepingModel: z.string().default("litellm/qwen"),
  autoApprove: z.boolean().default(true),
  maxRetries: z.number().int().min(1).max(10).default(3),
  workerTimeoutMs: z.number().int().min(5_000).default(5 * 60 * 1000),
  commandDenylist: z
    .array(z.string())
    .default([
      "git push --force",
      "git push -f",
      "git reset --hard",
      "rm -rf /",
      "rm -rf ~",
      "mkfs.",
      ":(){:|:&};:",
    ]),
  directEndpoint: z
    .object({
      baseURL: z.string().url().optional(),
      apiKeyEnv: z.string().default("OPENAI_API_KEY"),
      model: z.string().optional(),
    })
    .default({}),
});

export const WorktreeConfigSchema = z.object({
  enabled: z.boolean().default(true),
  dir: z.string().default(".awsom-worktrees"),
  base: z.enum(["head-plus-dirty", "head"]).default("head-plus-dirty"),
  autoApplyOnGreen: z.boolean().default(false),
  fallbackToDirect: z.boolean().default(true),
});

export const GuardrailsConfigSchema = z.object({
  diffExcerptMaxLines: z.number().int().min(20).max(5000).default(250),
  verifyOutputMaxLines: z.number().int().min(20).max(2000).default(150),
  escalateOnRepeatedFailure: z.boolean().default(true),
});

export const AwsomConfigSchema = z.object({
  architect: ArchitectConfigSchema.default({}),
  workers: WorkersConfigSchema.default({}),
  worktree: WorktreeConfigSchema.default({}),
  guardrails: GuardrailsConfigSchema.default({}),
});

export type AwsomConfig = z.infer<typeof AwsomConfigSchema>;

export function resolveConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return path.join(xdg || path.join(os.homedir(), ".config"), "awsom-harness");
}

export function resolveStateDir(): string {
  if (process.env.AWSOM_STATE_DIR) {
    return path.resolve(process.env.AWSOM_STATE_DIR);
  }
  const xdg = process.env.XDG_STATE_HOME;
  return path.join(xdg || path.join(os.homedir(), ".local", "state"), "awsom-harness");
}

export function getGlobalConfigPath(): string {
  return path.join(resolveConfigDir(), "config.json");
}

export function getProjectConfigPath(cwd: string): string {
  return path.join(path.resolve(cwd), "awsom-harness.json");
}

export function getDefaultConfig(): AwsomConfig {
  return AwsomConfigSchema.parse({});
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepMerge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined) continue;
    if (isPlainObject(val) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key] as Record<string, unknown>, val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

function readJsonIfExists(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid config JSON object in ${filePath}`);
  }
  return parsed;
}

export interface LoadConfigOptions {
  cwd?: string;
  globalConfigPath?: string;
  overrides?: Record<string, unknown>;
}

export function loadConfig(options: LoadConfigOptions = {}): AwsomConfig {
  let merged: Record<string, unknown> = {};

  const globalPath = options.globalConfigPath ?? getGlobalConfigPath();
  const globalRaw = readJsonIfExists(globalPath);
  if (globalRaw) {
    merged = deepMerge(merged, globalRaw);
  }

  if (options.cwd) {
    const projectRaw = readJsonIfExists(getProjectConfigPath(options.cwd));
    if (projectRaw) {
      merged = deepMerge(merged, projectRaw);
    }
  }

  const envPatch: Record<string, unknown> = {};
  const architectPatch: Record<string, unknown> = {};
  const workersPatch: Record<string, unknown> = {};

  if (process.env.AWSOM_ARCHITECT_MODEL) architectPatch.model = process.env.AWSOM_ARCHITECT_MODEL;
  if (process.env.AWSOM_ARCHITECT_EFFORT) architectPatch.effort = process.env.AWSOM_ARCHITECT_EFFORT;
  if (process.env.AWSOM_ARCHITECT_BACKEND) architectPatch.backend = process.env.AWSOM_ARCHITECT_BACKEND;
  if (process.env.AWSOM_AGY_TOKEN_FILE) architectPatch.tokenFile = process.env.AWSOM_AGY_TOKEN_FILE;
  if (process.env.AWSOM_AGY_OAUTH_CLIENT_ID) architectPatch.oauthClientId = process.env.AWSOM_AGY_OAUTH_CLIENT_ID;
  if (process.env.AWSOM_AGY_OAUTH_CLIENT_SECRET) architectPatch.oauthClientSecret = process.env.AWSOM_AGY_OAUTH_CLIENT_SECRET;
  if (process.env.AWSOM_CLOUD_CODE_URL) architectPatch.baseUrl = process.env.AWSOM_CLOUD_CODE_URL;
  if (process.env.AWSOM_BRIDGE_HOST) architectPatch.bridgeHost = process.env.AWSOM_BRIDGE_HOST;
  if (process.env.AWSOM_BRIDGE_PORT) {
    const port = Number(process.env.AWSOM_BRIDGE_PORT);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      architectPatch.bridgePort = port;
    }
  }
  if (process.env.AWSOM_AGY_BIN) architectPatch.agyBinary = process.env.AWSOM_AGY_BIN;

  if (process.env.AWSOM_QWEN_MODEL) {
    workersPatch.exploreModel = process.env.AWSOM_QWEN_MODEL;
    workersPatch.coderModel = process.env.AWSOM_QWEN_MODEL;
    workersPatch.verifyModel = process.env.AWSOM_QWEN_MODEL;
    workersPatch.housekeepingModel = process.env.AWSOM_QWEN_MODEL;
  }
  if (process.env.AWSOM_WORKER_DRIVER) workersPatch.driver = process.env.AWSOM_WORKER_DRIVER;
  if (process.env.AWSOM_OPENCODE_BIN) workersPatch.opencodeBinary = process.env.AWSOM_OPENCODE_BIN;

  if (Object.keys(architectPatch).length > 0) envPatch.architect = architectPatch;
  if (Object.keys(workersPatch).length > 0) envPatch.workers = workersPatch;

  if (Object.keys(envPatch).length > 0) {
    merged = deepMerge(merged, envPatch);
  }
  if (options.overrides) {
    merged = deepMerge(merged, options.overrides);
  }

  return AwsomConfigSchema.parse(merged);
}

export function saveConfig(filePath: string, config: AwsomConfig): void {
  const validated = AwsomConfigSchema.parse(config);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}
