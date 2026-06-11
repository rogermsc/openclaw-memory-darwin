/**
 * Ticket book: open decide-tickets per session key, mirrored to a JSON file
 * on every mutation so tickets survive gateway restarts.
 *
 * Pure module: node:fs only, no OpenClaw imports. Loaded lazily on first use;
 * writes are atomic (tmp file + rename) and serialized through an internal
 * queue so concurrent tool calls / hooks cannot interleave flushes.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

type BookFile = {
  version: 1;
  sessions: Record<string, string[]>;
};

export class TicketBook {
  private readonly filePath: string;
  private sessions: Map<string, string[]> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /** Record an open ticket against a session key (persists immediately). */
  record(sessionKey: string, ticketId: string): Promise<void> {
    return this.enqueue(async () => {
      const sessions = await this.ensureLoaded();
      const tickets = sessions.get(sessionKey) ?? [];
      if (!tickets.includes(ticketId)) tickets.push(ticketId);
      sessions.set(sessionKey, tickets);
      await this.flush(sessions);
    });
  }

  /** Remove and return every open ticket for a session key (persists immediately). */
  takeAll(sessionKey: string): Promise<string[]> {
    return this.enqueue(async () => {
      const sessions = await this.ensureLoaded();
      const tickets = sessions.get(sessionKey) ?? [];
      if (tickets.length === 0) return [];
      sessions.delete(sessionKey);
      await this.flush(sessions);
      return tickets;
    });
  }

  /** Read-only view of a session's open tickets. */
  peek(sessionKey: string): Promise<string[]> {
    return this.enqueue(async () => {
      const sessions = await this.ensureLoaded();
      return [...(sessions.get(sessionKey) ?? [])];
    });
  }

  /** Total open tickets across all sessions. */
  openCount(): Promise<number> {
    return this.enqueue(async () => {
      const sessions = await this.ensureLoaded();
      let count = 0;
      for (const tickets of sessions.values()) count += tickets.length;
      return count;
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureLoaded(): Promise<Map<string, string[]>> {
    if (this.sessions) return this.sessions;
    let loaded = new Map<string, string[]>();
    try {
      const text = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(text) as Partial<BookFile>;
      if (parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object") {
        for (const [key, value] of Object.entries(parsed.sessions)) {
          if (Array.isArray(value)) {
            const tickets = value.filter((t): t is string => typeof t === "string" && t.length > 0);
            if (tickets.length > 0) loaded.set(key, tickets);
          }
        }
      }
    } catch {
      // missing or corrupt file -> start empty (a lost ticket simply expires in the ledger)
      loaded = new Map();
    }
    this.sessions = loaded;
    return loaded;
  }

  private async flush(sessions: Map<string, string[]>): Promise<void> {
    const data: BookFile = { version: 1, sessions: Object.fromEntries(sessions) };
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}
