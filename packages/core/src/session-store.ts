import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "./config.js";
import { SessionRecordSchema, type SessionRecord, type UsageCounters } from "./contracts.js";

interface StoreFile {
  version: 1;
  sessions: Record<string, SessionRecord>;
}

export class SessionStore {
  readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(resolveStateDir(), "sessions.json");
  }

  private readAll(): StoreFile {
    if (!fs.existsSync(this.filePath)) {
      return { version: 1, sessions: {} };
    }
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<StoreFile>;
      const sessions: Record<string, SessionRecord> = {};
      if (parsed && typeof parsed.sessions === "object" && parsed.sessions !== null) {
        for (const [id, rec] of Object.entries(parsed.sessions)) {
          const res = SessionRecordSchema.safeParse(rec);
          if (res.success) sessions[id] = res.data;
        }
      }
      return { version: 1, sessions };
    } catch {
      return { version: 1, sessions: {} };
    }
  }

  private writeAll(data: StoreFile): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  get(ocSessionId: string): SessionRecord | undefined {
    const data = this.readAll();
    return data.sessions[ocSessionId];
  }

  list(): SessionRecord[] {
    const data = this.readAll();
    return Object.values(data.sessions).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  upsert(ocSessionId: string, patch: Partial<Omit<SessionRecord, "ocSessionId" | "createdAt">>): SessionRecord {
    const data = this.readAll();
    const now = new Date().toISOString();
    const existing = data.sessions[ocSessionId];
    const next: SessionRecord = SessionRecordSchema.parse({
      ocSessionId,
      cwd: patch.cwd ?? existing?.cwd ?? process.cwd(),
      agyConversationId: patch.agyConversationId ?? existing?.agyConversationId,
      architectModel: patch.architectModel ?? existing?.architectModel,
      architectTurns: patch.architectTurns ?? existing?.architectTurns ?? 0,
      qwenTasks: patch.qwenTasks ?? existing?.qwenTasks ?? 0,
      lastSyncedMessageCount: patch.lastSyncedMessageCount ?? existing?.lastSyncedMessageCount ?? 0,
      lastSyncedHeadSha: patch.lastSyncedHeadSha ?? existing?.lastSyncedHeadSha,
      lastSyncedDiffHash: patch.lastSyncedDiffHash ?? existing?.lastSyncedDiffHash,
      usage: patch.usage ?? existing?.usage ?? {
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cacheReadTokens: 0,
      },
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    data.sessions[ocSessionId] = next;
    this.writeAll(data);
    return next;
  }

  recordArchitectTurn(
    ocSessionId: string,
    input: {
      cwd: string;
      agyConversationId?: string;
      architectModel?: string;
      usageDelta?: Partial<UsageCounters>;
      syncedMessageCount?: number;
      syncedHeadSha?: string;
      syncedDiffHash?: string;
    }
  ): SessionRecord {
    const existing = this.get(ocSessionId);
    const prevUsage = existing?.usage ?? {
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
    };
    const delta = input.usageDelta ?? {};
    return this.upsert(ocSessionId, {
      cwd: input.cwd,
      agyConversationId: input.agyConversationId ?? existing?.agyConversationId,
      architectModel: input.architectModel ?? existing?.architectModel,
      architectTurns: (existing?.architectTurns ?? 0) + 1,
      lastSyncedMessageCount: input.syncedMessageCount ?? existing?.lastSyncedMessageCount ?? 0,
      lastSyncedHeadSha: input.syncedHeadSha ?? existing?.lastSyncedHeadSha,
      lastSyncedDiffHash: input.syncedDiffHash ?? existing?.lastSyncedDiffHash,
      usage: {
        inputTokens: prevUsage.inputTokens + (delta.inputTokens ?? 0),
        outputTokens: prevUsage.outputTokens + (delta.outputTokens ?? 0),
        thinkingTokens: prevUsage.thinkingTokens + (delta.thinkingTokens ?? 0),
        cacheReadTokens: prevUsage.cacheReadTokens + (delta.cacheReadTokens ?? 0),
      },
    });
  }

  recordQwenTask(ocSessionId: string, cwd: string): SessionRecord {
    const existing = this.get(ocSessionId);
    return this.upsert(ocSessionId, {
      cwd,
      qwenTasks: (existing?.qwenTasks ?? 0) + 1,
    });
  }

  delete(ocSessionId: string): boolean {
    const data = this.readAll();
    if (!(ocSessionId in data.sessions)) return false;
    delete data.sessions[ocSessionId];
    this.writeAll(data);
    return true;
  }
}
