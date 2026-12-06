import crypto from "node:crypto";
import path from "node:path";

export interface CommandCheckResult {
  denied: boolean;
  matchedRule?: string;
}

/**
 * Checks whether a shell command matches any entry in the denylist.
 * Supports plain case-insensitive substring rules (with whitespace normalized)
 * and `regex:<pattern>` rules.
 */
export function checkCommandSafety(command: string, denylist: readonly string[]): CommandCheckResult {
  const normalized = command.trim().replace(/\s+/g, " ");
  const lower = normalized.toLowerCase();

  for (const rule of denylist) {
    const trimmed = rule.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith("regex:")) {
      const pattern = trimmed.slice("regex:".length);
      try {
        const re = new RegExp(pattern, "i");
        if (re.test(normalized)) {
          return { denied: true, matchedRule: trimmed };
        }
      } catch {
        // Ignore malformed user regex rather than crashing tool execution.
      }
      continue;
    }

    const normalizedRule = trimmed.replace(/\s+/g, " ").toLowerCase();
    if (lower.includes(normalizedRule)) {
      return { denied: true, matchedRule: trimmed };
    }
  }

  return { denied: false };
}

export function isPathInsideRoot(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(resolvedRoot, candidatePath);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`);
}

export function truncateLines(
  text: string,
  maxLines: number
): { text: string; truncated: boolean; totalLines: number } {
  if (!text) return { text: "", truncated: false, totalLines: 0 };
  const lines = text.split(/\r?\n/);
  if (lines.length <= maxLines) {
    return { text, truncated: false, totalLines: lines.length };
  }
  const head = lines.slice(0, maxLines).join("\n");
  const omitted = lines.length - maxLines;
  return {
    text: `${head}\n... [truncated ${omitted} additional line(s)]`,
    truncated: true,
    totalLines: lines.length,
  };
}

/**
 * Produces a normalized fingerprint for build/test failure output so repeated
 * identical failures trigger early escalation rather than burning retries.
 */
export function fingerprintError(output: string): string {
  const normalized = output
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, "<ts>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds)\b/g, "<dur>")
    .replace(/0x[0-9a-f]+/g, "<hex>")
    .replace(/:\d+:\d+/g, ":<line>:<col>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 4000);

  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export function sanitizeTaskId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `task-${Date.now()}`;
}
