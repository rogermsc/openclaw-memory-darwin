/**
 * End-to-end bridge test WITHOUT OpenClaw.
 *
 * Drives the plugin's own shell-out module (LedgerClient) + TicketBook +
 * settlement planning against the real darwin-memo CLI, simulating the
 * recall -> agent_end -> settle lifecycle, and asserts that energy moved.
 *
 * Run: node --experimental-strip-types scripts/e2e-bridge.ts
 * Override the CLI with DARWIN_MEMO=/path/to/darwin-memo.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";

import { LedgerClient, type CommandRunner } from "../src/ledger-cli.ts";
import { TicketBook } from "../src/ticket-book.ts";
import { planSettlement, sessionKeyOf } from "../src/settlement.ts";

const COMMAND =
  process.env.DARWIN_MEMO ?? "/Users/rogersimoes/darwin-memo-clibridge/.venv/bin/darwin-memo";
const MEMORY_PATH = "/tmp/plugin-e2e-memory.json";
const TICKETS_PATH = "/tmp/plugin-e2e-tickets.json";

const execFileAsync = promisify(execFile);

// Plain-Node stand-in for api.runtime.system.runCommandWithTimeout.
const runner: CommandRunner = async (argv, timeoutMs) => {
  try {
    const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), {
      timeout: timeoutMs,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; killed?: boolean };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? String(err),
      termination: e.killed ? "timeout" : "exit",
    };
  }
};

async function cleanup(): Promise<void> {
  await rm(MEMORY_PATH, { force: true });
  await rm(TICKETS_PATH, { force: true });
}

async function main(): Promise<void> {
  await cleanup();

  const ledger = new LedgerClient(
    { command: COMMAND, memoryPath: MEMORY_PATH, resourceScale: 1.0, commandTimeoutMs: 15000 },
    runner,
  );
  const book = new TicketBook(TICKETS_PATH);
  const deltas = { successDelta: 1.0, failureDelta: -1.0 };

  // 1. Store a lesson (what memory_store does).
  const { entryId } = await ledger.add(
    "Which port should the learning app dev server use?",
    "Use port 3001; port 3000 is owned by another service.",
    "e2e-bridge",
  );
  assert.ok(entryId.length > 0, "add returned an entry id");
  console.log(`PASS add: entry ${entryId}`);

  const statsBefore = await ledger.stats();
  const energyBefore = statsBefore.total_energy as number;
  assert.equal(typeof energyBefore, "number");
  console.log(`PASS stats before: total_energy=${energyBefore}`);

  // 2. Recall (what memory_recall does): decide answers and opens a ticket.
  const ctx = { sessionKey: "e2e-session" };
  const outcome = await ledger.decide("what port should the learning app run on?");
  assert.equal(outcome.silent, false, "memory answered");
  assert.ok(outcome.ticketId, "decide opened a ticket");
  assert.ok(outcome.answer?.includes("3001"), "answer is the stored lesson");
  await book.record(sessionKeyOf(ctx), outcome.ticketId!);
  console.log(`PASS decide: ticket ${outcome.ticketId} answer="${outcome.answer}"`);

  const statsOpen = await ledger.stats();
  assert.equal(statsOpen.pending_tickets, 1, "one pending ticket in the ledger");

  // 3. Silent path: unrelated query opens no ticket.
  const silent = await ledger.decide("how do quasars form in the early universe?");
  assert.equal(silent.silent, true, "memory is silent on unrelated queries");
  assert.equal(silent.ticketId, null);
  console.log("PASS silent decide: no ticket opened");

  // 4. Simulated agent_end (what the hook does): take tickets, settle each.
  const tickets = await book.takeAll(sessionKeyOf(ctx));
  assert.deepEqual(tickets.map((t) => t.id), [outcome.ticketId]);
  const plan = planSettlement({ success: true, durationMs: 4321 }, deltas);
  assert.equal(plan.delta, 1.0);
  for (const ticket of tickets) {
    const { settled } = await ledger.settle(ticket.id, plan.delta, plan.detail);
    assert.equal(settled, true, `ticket ${ticket.id} settled`);
  }
  console.log(`PASS settle: ${tickets.length} ticket(s) at delta ${plan.delta} ("${plan.detail}")`);

  // 5. Assert the energy actually moved in the ledger.
  const statsAfter = await ledger.stats();
  const energyAfter = statsAfter.total_energy as number;
  assert.equal(statsAfter.pending_tickets, 0, "no pending tickets after settlement");
  assert.ok(
    energyAfter > energyBefore,
    `energy moved up after success settle (${energyBefore} -> ${energyAfter})`,
  );
  console.log(`PASS stats after: total_energy=${energyBefore} -> ${energyAfter}, pending_tickets=0`);

  // 6. Ticket book is empty again and unknown settles report settled=false.
  assert.equal(await book.openCount(), 0);
  const ghost = await ledger.settle("no-such-ticket", 1.0);
  assert.equal(ghost.settled, false, "unknown ticket reports settled=false");
  console.log("PASS ghost settle: settled=false for unknown ticket");

  await cleanup();
  console.log("E2E BRIDGE TEST: ALL PASS");
}

main().catch(async (err) => {
  console.error("E2E BRIDGE TEST FAILED:", err);
  await cleanup();
  process.exit(1);
});
