/**
 * Ticket book: open decide-tickets per session key, mirrored to a JSON file
 * on every mutation so tickets survive gateway restarts.
 *
 * Tickets carry the wall-clock time they were opened, so settlement can
 * tell a ticket this run opened from one orphaned by a run that died
 * without firing agent_end — settling an orphan with the CURRENT run's
 * outcome would attribute the wrong measurement to old decisions.
 *
 * The book also persists `lastTickAt`, so the periodic ledger tick
 * survives gateway restarts instead of restarting its countdown from
 * zero every boot.
 *
 * Pure module: node:fs only, no OpenClaw imports. Loaded lazily on first
 * use; writes are atomic (tmp file + rename) and serialized through an
 * internal queue so concurrent tool calls / hooks cannot interleave
 * flushes.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

export type OpenTicket = {
  id: string;
  /** Epoch ms when the ticket was recorded. */
  at: number;
};

type BookFile = {
  version: 2;
  sessions: Record<string, OpenTicket[]>;
  /** Epoch ms of the last completed periodic ledger tick, if any. */
  lastTickAt?: number;
};

export class TicketBook {
  private readonly filePath: string;
  private sessions: Map<string, OpenTicket[]> | null = null;
  private lastTick: number | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /** Record an open ticket against a session key (persists immediately). */
  record(sessionKey: string, ticketId: string): Promise<void> {
    return this.enqueue(async () => {
      const sessions = await this.ensureLoaded();
      const tickets = sessions.get(sessionKey) ?? [];
      if (!tickets.some((t) => t.id === ticketId)) {
        tickets.push({ id: ticketId, at: Date.now() });
      }
      sessions.set(sessionKey, tickets);
      await this.flush(sessions);
    });
  }

  /** Remove and return every open ticket for a session key (persists immediately). */
  takeAll(sessionKey: string): Promise<OpenTicket[]> {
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
  peek(sessionKey: string): Promise<OpenTicket[]> {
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

  /** Epoch ms of the last completed periodic tick, or undefined. */
  lastTickAt(): Promise<number | undefined> {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      return this.lastTick;
    });
  }

  /** Record a completed periodic tick (persists immediately). */
  setLastTickAt(epochMs: number): Promise<void> {
    return this.enqueue(async () => {
      const sessions = await this.ensureLoaded();
      this.lastTick = epochMs;
      await this.flush(sessions);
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

  private async ensureLoaded(): Promise<Map<string, OpenTicket[]>> {
    if (this.sessions) return this.sessions;
    let loaded = new Map<string, OpenTicket[]>();
    try {
      const text = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(text) as {
        sessions?: Record<string, unknown>;
        lastTickAt?: unknown;
      };
      if (parsed && typeof parsed === "object" && parsed.sessions) {
        for (const [key, value] of Object.entries(parsed.sessions)) {
          if (!Array.isArray(value)) continue;
          const tickets: OpenTicket[] = [];
          for (const item of value) {
            if (typeof item === "string" && item.length > 0) {
              // v1 entry (bare id, no timestamp): treat as opened now
              // rather than spuriously abandoning everything on upgrade.
              tickets.push({ id: item, at: Date.now() });
            } else if (
              item &&
              typeof item === "object" &&
              typeof (item as OpenTicket).id === "string" &&
              typeof (item as OpenTicket).at === "number"
            ) {
              tickets.push({ id: (item as OpenTicket).id, at: (item as OpenTicket).at });
            }
          }
          if (tickets.length > 0) loaded.set(key, tickets);
        }
      }
      if (typeof parsed?.lastTickAt === "number") this.lastTick = parsed.lastTickAt;
    } catch {
      // missing or corrupt file -> start empty (a lost ticket simply expires in the ledger)
      loaded = new Map();
    }
    this.sessions = loaded;
    return loaded;
  }

  private async flush(sessions: Map<string, OpenTicket[]>): Promise<void> {
    const data: BookFile = { version: 2, sessions: Object.fromEntries(sessions) };
    if (this.lastTick !== undefined) data.lastTickAt = this.lastTick;
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}
