import { truncateLines, type SessionRecord, type WorkingTreeFingerprint } from "@awsom/core";

export interface OpenAIMessage {
  role: string;
  content: string | Array<{ type?: string; text?: string }> | null | undefined;
}

export function extractMessageText(content: OpenAIMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

export interface SyncDeltaResult {
  promptToSend: string;
  hasSyncDelta: boolean;
  nonSystemCount: number;
}

/**
 * Extracts the latest user message and prepends a compact Sync Delta whenever
 * intervening Builder turns or workspace git edits happened since the last
 * Architect turn on this session.
 */
export function buildArchitectPromptWithSyncDelta(params: {
  messages: OpenAIMessage[];
  sessionRecord?: SessionRecord;
  workspace: WorkingTreeFingerprint;
}): SyncDeltaResult {
  const nonSystem = params.messages.filter((m) => m.role !== "system" && m.role !== "developer");
  if (nonSystem.length === 0) {
    return { promptToSend: "", hasSyncDelta: false, nonSystemCount: 0 };
  }

  // Find latest user turn.
  let lastUserIdx = nonSystem.length - 1;
  for (let i = nonSystem.length - 1; i >= 0; i--) {
    if (nonSystem[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  const latestUserText = extractMessageText(nonSystem[lastUserIdx].content).trim();
  const prevSynced = params.sessionRecord?.lastSyncedMessageCount ?? 0;

  const deltaParts: string[] = [];

  // Intervening turns between the previous Architect exchange and this new user message.
  // Normal consecutive Architect turns increase nonSystem count by 2 (previous assistant + new user),
  // so anything strictly between `prevSynced` and `lastUserIdx` (excluding the 1 expected assistant reply)
  // represents Builder / external conversation turns that agy has not seen.
  if (params.sessionRecord && prevSynced > 0 && lastUserIdx > prevSynced) {
    // If previous turn was synced as [user, assistant] => prevSynced == lastUserIdx.
    // Any slice from prevSynced..lastUserIdx is unseen context.
    const unseen = nonSystem.slice(prevSynced, lastUserIdx);
    const meaningful = unseen
      .map((m) => {
        const text = extractMessageText(m.content).trim();
        if (!text) return null;
        return `[${m.role}]: ${truncateLines(text, 12).text}`;
      })
      .filter((x): x is string => Boolean(x));

    if (meaningful.length > 0) {
      deltaParts.push("Recent conversation turns outside Architect mode:", ...meaningful.slice(-6));
    }
  }

  // Git workspace drift since last Architect turn.
  if (params.sessionRecord && params.workspace.isGit) {
    const headChanged =
      params.sessionRecord.lastSyncedHeadSha &&
      params.workspace.headSha &&
      params.sessionRecord.lastSyncedHeadSha !== params.workspace.headSha;
    const diffChanged =
      params.sessionRecord.lastSyncedDiffHash &&
      params.workspace.diffHash &&
      params.sessionRecord.lastSyncedDiffHash !== params.workspace.diffHash;

    if (headChanged || diffChanged) {
      const gitLines: string[] = ["Workspace changes since your last turn:"];
      if (headChanged) {
        gitLines.push(
          `- HEAD moved: ${params.sessionRecord.lastSyncedHeadSha?.slice(0, 8)} -> ${params.workspace.headSha?.slice(0, 8)}`
        );
      }
      if (params.workspace.diffStat) {
        gitLines.push(`- Working tree diff stat:\n${truncateLines(params.workspace.diffStat, 25).text}`);
      } else {
        gitLines.push("- Working tree is now clean.");
      }
      deltaParts.push(gitLines.join("\n"));
    }
  }

  // Next synced count accounts for this user message plus the assistant response OpenCode will append.
  const nextSyncedCount = lastUserIdx + 2;

  if (deltaParts.length === 0) {
    return {
      promptToSend: latestUserText,
      hasSyncDelta: false,
      nonSystemCount: nextSyncedCount,
    };
  }

  const promptToSend = [
    "[Sync Delta — Builder / Workspace Activity Since Last Architect Turn]",
    deltaParts.join("\n\n"),
    "---",
    latestUserText,
  ].join("\n\n");

  return {
    promptToSend,
    hasSyncDelta: true,
    nonSystemCount: nextSyncedCount,
  };
}
