/**
 * OpenClaw Memory (Darwin) Plugin
 *
 * Outcome-settled agent memory backed by the darwin-memo ledger CLI.
 * Lessons earn or lose energy from MEASURED run outcomes (agent_end
 * success/failure) instead of being curated by anyone:
 *
 *  - memory_recall shells out to `darwin-memo ledger <file> decide <query>`,
 *    which answers AND opens a ticket against the answering entry.
 *  - The ticket is recorded per session; on agent_end every open ticket for
 *    that session is settled with successDelta or failureDelta.
 *  - A background service runs `ledger tick` (upkeep, deaths, expiry).
 *
 * Targets the installed host SDK (openclaw 2026.3.24) only. Zero runtime
 * npm dependencies; tool parameter schemas are plain JSON Schema objects
 * (the host validates tool params with Ajv, so TypeBox is not required).
 *
 * register(api) is side-effect-light: no spawning and no filesystem writes
 * happen at registration; everything is lazy (first tool call / hook / tick).
 * Memory failures never kill an agent run: every tool handler returns errors
 * as tool results and every hook wraps errors into logged warnings.
 */

import path from "node:path";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";

import { CONFIG_JSON_SCHEMA, resolveConfig, type DarwinMemoryConfig } from "./src/config.ts";
import { LedgerClient, type CommandRunner } from "./src/ledger-cli.ts";
import { TicketBook } from "./src/ticket-book.ts";
import { planSettlement, sessionKeyOf, type AgentEndEvent } from "./src/settlement.ts";
import { buildMemoryPromptSection, formatRecallResult } from "./src/prompt.ts";

const PLUGIN_ID = "openclaw-memory-darwin";

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
};

function textResult(text: string, details: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], details };
}

function errorResult(operation: string, err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return textResult(`${operation} failed: ${message}`, { error: message });
}

const configSchema = {
  jsonSchema: CONFIG_JSON_SCHEMA as Record<string, unknown>,
  validate(value: unknown) {
    const result = resolveConfig(value, "<stateDir>/memory/darwin/memory.json");
    if (result.ok) return { ok: true as const, value };
    return { ok: false as const, errors: result.errors };
  },
};

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "Memory (Darwin)",
  description:
    "Outcome-settled agent memory: lessons earn or lose energy from measured run outcomes via the darwin-memo ledger.",
  kind: "memory",
  configSchema,
  register(api: any) {
    const stateDir: string = resolveStateDir();
    const defaultMemoryPath = path.join(stateDir, "memory", "darwin", "memory.json");

    const parsed = resolveConfig(api.pluginConfig, defaultMemoryPath);
    if (!parsed.ok) {
      const reason = parsed.errors.join("; ");
      api.logger.error(`${PLUGIN_ID}: invalid config — ${reason}`);
      // Stay loadable so doctor/config edits can fix it (lancedb 2026.6.5 pattern).
      api.registerService({
        id: `${PLUGIN_ID}-tick`,
        start: () => {
          api.logger.warn(`${PLUGIN_ID}: disabled until configured (${reason})`);
        },
      });
      return;
    }
    const cfg: DarwinMemoryConfig = parsed.value;

    // Lazy: constructed objects do not touch the filesystem or spawn anything here.
    const ticketBook = new TicketBook(path.join(stateDir, "memory", "darwin", "tickets.json"));
    const runner: CommandRunner = async (argv, timeoutMs) => {
      const result = await api.runtime.system.runCommandWithTimeout(argv, { timeoutMs });
      return {
        code: result.code,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        termination: result.termination,
      };
    };
    const ledger = new LedgerClient(
      {
        command: cfg.command,
        memoryPath: cfg.memoryPath,
        resourceScale: cfg.resourceScale,
        commandTimeoutMs: cfg.commandTimeoutMs,
      },
      runner,
    );

    // The memory slot removed core's prompt section; provide the replacement.
    api.registerMemoryPromptSection(buildMemoryPromptSection);

    // memory_recall is a factory so it can read the session identity from the
    // tool context and record tickets against the right session.
    api.registerTool(
      (toolCtx: any) => ({
        name: "memory_recall",
        label: "Memory Recall (Darwin)",
        description:
          "Consult outcome-settled memory before risky or recurring decisions. Returns the most credible relevant lesson plus a ticket that is settled automatically by this run's outcome.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "What you are about to decide or do, phrased as a question",
            },
          },
          required: ["query"],
        },
        async execute(_toolCallId: string, params: Record<string, unknown>): Promise<ToolResult> {
          try {
            const query = typeof params.query === "string" ? params.query.trim() : "";
            if (!query) {
              return textResult("memory_recall requires a non-empty query.", {
                error: "missing_query",
              });
            }
            const outcome = await ledger.decide(query);
            if (outcome.silent || outcome.ticketId === null || outcome.answer === null) {
              return textResult("Memory has nothing relevant for this query.", {
                silent: true,
                count: 0,
              });
            }
            try {
              await ticketBook.record(sessionKeyOf(toolCtx), outcome.ticketId);
            } catch (recordErr) {
              // The ticket is already open in the ledger; if we cannot
              // remember it, release its escrow now rather than letting
              // it pin entries until expiry with nobody to settle it.
              await ledger.abandon(outcome.ticketId).catch(() => undefined);
              throw recordErr;
            }
            return textResult(formatRecallResult(outcome.answer, outcome.ticketId), {
              silent: false,
              ticketId: outcome.ticketId,
            });
          } catch (err) {
            api.logger.warn(`${PLUGIN_ID}: recall failed: ${String(err)}`);
            return errorResult("Memory recall", err);
          }
        },
      }),
      { name: "memory_recall" },
    );

    api.registerTool(
      {
        name: "memory_store",
        label: "Memory Store (Darwin)",
        description:
          "Store a durable lesson in outcome-settled memory as a self-contained question + answer pair. It starts at spawn energy and survives only if it keeps helping runs succeed.",
        parameters: {
          type: "object",
          properties: {
            question: {
              type: "string",
              description: "The future question this lesson answers (self-contained)",
            },
            answer: { type: "string", description: "The lesson itself (self-contained)" },
            source: {
              type: "string",
              description: "Optional provenance note (e.g. agent or run identifier)",
            },
          },
          required: ["question", "answer"],
        },
        async execute(_toolCallId: string, params: Record<string, unknown>): Promise<ToolResult> {
          try {
            const question = typeof params.question === "string" ? params.question.trim() : "";
            const answer = typeof params.answer === "string" ? params.answer.trim() : "";
            if (!question || !answer) {
              return textResult("memory_store requires both question and answer.", {
                error: "missing_param",
              });
            }
            const source = typeof params.source === "string" && params.source.trim() !== ""
              ? params.source.trim()
              : undefined;
            const { entryId } = await ledger.add(question, answer, source);
            return textResult(`Stored lesson ${entryId}.`, { action: "created", entryId });
          } catch (err) {
            api.logger.warn(`${PLUGIN_ID}: store failed: ${String(err)}`);
            return errorResult("Memory store", err);
          }
        },
      },
      { name: "memory_store" },
    );

    api.registerTool(
      {
        name: "memory_forget",
        label: "Memory Forget (Darwin)",
        description: "Bury a memory entry by its id (from a previous recall or store).",
        parameters: {
          type: "object",
          properties: {
            entryId: { type: "string", description: "Entry id to bury" },
          },
          required: ["entryId"],
        },
        async execute(_toolCallId: string, params: Record<string, unknown>): Promise<ToolResult> {
          try {
            const entryId = typeof params.entryId === "string" ? params.entryId.trim() : "";
            if (!entryId) {
              return textResult("memory_forget requires entryId.", { error: "missing_param" });
            }
            const { forgotten, reason } = await ledger.forget(entryId);
            if (forgotten) {
              return textResult(`Entry ${entryId} buried.`, { action: "deleted", entryId });
            }
            if (reason) {
              // Escrow refusal: the entry is alive but a pending ticket
              // names it; burying it now would falsify that settlement.
              return textResult(
                `Entry ${entryId} not buried: ${reason}. It can be forgotten once its pending outcome settles.`,
                { action: "refused", entryId, reason },
              );
            }
            return textResult(`Entry ${entryId} not found (already dead or never existed).`, {
              action: "not_found",
              entryId,
            });
          } catch (err) {
            api.logger.warn(`${PLUGIN_ID}: forget failed: ${String(err)}`);
            return errorResult("Memory forget", err);
          }
        },
      },
      { name: "memory_forget" },
    );

    // Settlement: every open ticket for the ending session gets the measured
    // outcome. Tickets are removed from the book first, regardless of settle
    // result (the CLI reports {"settled": false} for unknown/expired tickets).
    api.on("agent_end", async (event: AgentEndEvent, ctx: any) => {
      try {
        const key = sessionKeyOf(ctx);
        const tickets = await ticketBook.takeAll(key);
        if (tickets.length === 0) return;
        const plan = planSettlement(event, {
          successDelta: cfg.successDelta,
          failureDelta: cfg.failureDelta,
        });
        const maxAgeMs = cfg.maxTicketAgeHours * 60 * 60 * 1000;
        let settledCount = 0;
        for (const ticket of tickets) {
          // A ticket orphaned by a run that died without agent_end must
          // not inherit THIS run's outcome: stale tickets are abandoned
          // (settled at zero), the honest reading of "never measured".
          const stale = maxAgeMs > 0 && Date.now() - ticket.at > maxAgeMs;
          try {
            if (stale) {
              await ledger.abandon(ticket.id);
              api.logger.info(`${PLUGIN_ID}: abandoned stale ticket ${ticket.id}`);
              continue;
            }
            const { settled } = await ledger.settle(ticket.id, plan.delta, plan.detail);
            if (settled) {
              settledCount += 1;
            } else {
              api.logger.warn(
                `${PLUGIN_ID}: ticket ${ticket.id} not settled (unknown or expired in ledger)`,
              );
            }
          } catch (err) {
            // The settle never reached the ledger: put the ticket back
            // so a later agent_end (or staleness) resolves it, instead
            // of leaving it pinned in escrow until ledger expiry.
            await ticketBook.record(key, ticket.id).catch(() => undefined);
            api.logger.warn(`${PLUGIN_ID}: settle ${ticket.id} failed (re-queued): ${String(err)}`);
          }
        }
        api.logger.info(
          `${PLUGIN_ID}: settled ${settledCount}/${tickets.length} ticket(s) for "${key}" (delta ${plan.delta})`,
        );
      } catch (err) {
        api.logger.warn(`${PLUGIN_ID}: settlement failed: ${String(err)}`);
      }
    });

    // Periodic upkeep: deaths, consolidation, ticket expiry.
    let tickTimer: ReturnType<typeof setInterval> | null = null;
    let tickInFlight = false;
    const runTick = async () => {
      if (tickInFlight) return; // a slow tick must not stack another
      tickInFlight = true;
      try {
        const out = await ledger.tick();
        await ticketBook.setLastTickAt(Date.now());
        api.logger.info(`${PLUGIN_ID}: tick ${JSON.stringify(out)}`);
      } catch (err) {
        api.logger.warn(`${PLUGIN_ID}: tick failed: ${String(err)}`);
      } finally {
        tickInFlight = false;
      }
    };
    api.registerService({
      id: `${PLUGIN_ID}-tick`,
      start: () => {
        if (cfg.tickIntervalHours <= 0) {
          api.logger.info(`${PLUGIN_ID}: periodic tick disabled (tickIntervalHours <= 0)`);
          return;
        }
        // Node clamps setInterval delays above 2^31-1 ms to 1 ms (a
        // tick-per-millisecond subprocess storm); cap explicitly. The
        // catch-up check below keeps long cadences honest anyway.
        const intervalMs = Math.min(cfg.tickIntervalHours * 60 * 60 * 1000, 2 ** 31 - 1);
        // Catch up after restarts: the countdown is volatile, the
        // last-tick timestamp is not.
        void ticketBook
          .lastTickAt()
          .then((last) => {
            if (last === undefined || Date.now() - last >= intervalMs) return runTick();
          })
          .catch(() => undefined);
        tickTimer = setInterval(() => {
          void runTick();
        }, intervalMs);
        tickTimer.unref?.();
        api.logger.info(`${PLUGIN_ID}: tick service started (every ${cfg.tickIntervalHours}h)`);
      },
      stop: () => {
        if (tickTimer) {
          clearInterval(tickTimer);
          tickTimer = null;
        }
      },
    });

    api.logger.info(`${PLUGIN_ID}: registered (ledger: ${cfg.memoryPath}, command: ${cfg.command}, lazy init)`);
  },
});
