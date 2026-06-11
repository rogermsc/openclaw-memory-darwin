import { test } from "node:test";
import assert from "node:assert/strict";

import {
  LedgerClient,
  buildLedgerArgv,
  parseLastJsonLine,
  tailOf,
  type CommandRunner,
  type LedgerSettings,
} from "../src/ledger-cli.ts";

const SETTINGS: LedgerSettings = {
  command: "darwin-memo",
  memoryPath: "/tmp/mem.json",
  resourceScale: 1.5,
  commandTimeoutMs: 1000,
};

test("buildLedgerArgv puts scale before the subcommand", () => {
  assert.deepEqual(buildLedgerArgv(SETTINGS, ["decide", "what now?"]), [
    "darwin-memo",
    "ledger",
    "/tmp/mem.json",
    "--scale",
    "1.5",
    "decide",
    "what now?",
  ]);
});

test("parseLastJsonLine parses a single JSON line", () => {
  assert.deepEqual(parseLastJsonLine('{"settled": true}\n'), { settled: true });
});

test("parseLastJsonLine skips warning noise before the JSON line", () => {
  const stdout = 'WARNING: something is deprecated\nstray text\n{"answer": "a", "ticket_id": "t1", "silent": false}\n';
  assert.deepEqual(parseLastJsonLine(stdout), { answer: "a", ticket_id: "t1", silent: false });
});

test("parseLastJsonLine scans backwards past trailing non-JSON noise", () => {
  const stdout = '{"entry_id": "abc"}\ntrailing log line\n';
  assert.deepEqual(parseLastJsonLine(stdout), { entry_id: "abc" });
});

test("parseLastJsonLine throws a friendly error on garbage", () => {
  assert.throws(() => parseLastJsonLine("not json at all\n"), /did not print a JSON object/);
  assert.throws(() => parseLastJsonLine(""), /did not print a JSON object/);
});

test("tailOf truncates from the end and flattens whitespace", () => {
  assert.equal(tailOf("a   b\n\nc"), "a b c");
  const long = "x".repeat(500);
  const tail = tailOf(long, 100);
  assert.equal(tail.length, 103);
  assert.ok(tail.startsWith("..."));
});

function runnerReturning(result: { code: number | null; stdout: string; stderr: string; termination?: string }): {
  run: CommandRunner;
  calls: { argv: string[]; timeoutMs: number }[];
} {
  const calls: { argv: string[]; timeoutMs: number }[] = [];
  const run: CommandRunner = async (argv, timeoutMs) => {
    calls.push({ argv, timeoutMs });
    return result;
  };
  return { run, calls };
}

test("decide maps the CLI JSON to a DecideOutcome", async () => {
  const { run, calls } = runnerReturning({
    code: 0,
    stdout: '{"answer": "use port 3001", "ticket_id": "t-99", "silent": false}\n',
    stderr: "",
  });
  const client = new LedgerClient(SETTINGS, run);
  const outcome = await client.decide("which port?");
  assert.deepEqual(outcome, { answer: "use port 3001", ticketId: "t-99", silent: false });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].argv.slice(-3), ["decide", "--", "which port?"]);
  assert.equal(calls[0].timeoutMs, 1000);
});

test("decide treats null ticket as silent", async () => {
  const { run } = runnerReturning({
    code: 0,
    stdout: '{"answer": null, "ticket_id": null, "silent": true}\n',
    stderr: "",
  });
  const outcome = await new LedgerClient(SETTINGS, run).decide("anything?");
  assert.deepEqual(outcome, { answer: null, ticketId: null, silent: true });
});

test("settle passes delta and optional detail", async () => {
  const { run, calls } = runnerReturning({ code: 0, stdout: '{"settled": true}\n', stderr: "" });
  const client = new LedgerClient(SETTINGS, run);
  const result = await client.settle("t-1", -1, "agent_end success=false");
  assert.deepEqual(result, { settled: true });
  assert.deepEqual(calls[0].argv.slice(-6), ["settle", "--detail", "agent_end success=false", "--", "t-1", "-1"]);

  await client.settle("t-2", 1);
  assert.deepEqual(calls[1].argv.slice(-4), ["settle", "--", "t-2", "1"]);
});

test("settle reports settled=false for unknown tickets", async () => {
  const { run } = runnerReturning({ code: 0, stdout: '{"settled": false}\n', stderr: "" });
  const result = await new LedgerClient(SETTINGS, run).settle("ghost", 1);
  assert.deepEqual(result, { settled: false });
});

test("add passes --source only when given", async () => {
  const { run, calls } = runnerReturning({ code: 0, stdout: '{"entry_id": "e-1"}\n', stderr: "" });
  const client = new LedgerClient(SETTINGS, run);
  const result = await client.add("q", "a", "agent-x");
  assert.deepEqual(result, { entryId: "e-1" });
  assert.deepEqual(calls[0].argv.slice(-6), ["add", "--source", "agent-x", "--", "q", "a"]);

  await client.add("q2", "a2");
  assert.deepEqual(calls[1].argv.slice(-4), ["add", "--", "q2", "a2"]);
});

test("non-zero exit becomes an error carrying the stderr tail", async () => {
  const { run } = runnerReturning({
    code: 2,
    stdout: "",
    stderr: "usage: darwin-memo ledger ...\nerror: unrecognized arguments: --bogus",
  });
  await assert.rejects(
    () => new LedgerClient(SETTINGS, run).stats(),
    /exited with code 2.*unrecognized arguments/s,
  );
});

test("timeout termination becomes a friendly error", async () => {
  const { run } = runnerReturning({ code: null, stdout: "", stderr: "", termination: "timeout" });
  await assert.rejects(
    () => new LedgerClient(SETTINGS, run).tick(),
    /timed out after 1000ms/,
  );
});

test("runner rejection is wrapped with the command name", async () => {
  const run: CommandRunner = async () => {
    throw new Error("spawn ENOENT");
  };
  await assert.rejects(
    () => new LedgerClient(SETTINGS, run).stats(),
    /failed to run darwin-memo: .*ENOENT/,
  );
});

test("dash-leading agent strings ride after the -- separator", () => {
  // argparse reads dash-leading positionals as options unless they
  // follow "--"; agent text like "--help" or "-k something" must not
  // be interpretable as flags.
  const argv = buildLedgerArgv(SETTINGS, ["decide", "--", "--help"]);
  assert.deepEqual(argv.slice(-3), ["decide", "--", "--help"]);
});

test("exec serializes concurrent invocations", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const runner: CommandRunner = async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return { code: 0, stdout: '{"settled": true}\n', stderr: "" };
  };
  const client = new LedgerClient(SETTINGS, runner);
  await Promise.all([
    client.settle("t1", 1),
    client.settle("t2", 1),
    client.settle("t3", 1),
  ]);
  assert.equal(maxInFlight, 1, "one darwin-memo process at a time");
});

test("a failed invocation does not poison the queue", async () => {
  let calls = 0;
  const runner: CommandRunner = async () => {
    calls += 1;
    if (calls === 1) return { code: 2, stdout: "", stderr: "boom" };
    return { code: 0, stdout: '{"settled": true}\n', stderr: "" };
  };
  const client = new LedgerClient(SETTINGS, runner);
  await assert.rejects(() => client.settle("t1", 1), /exited with code 2/);
  assert.deepEqual(await client.settle("t2", 1), { settled: true });
});

test("forget surfaces the escrow reason", async () => {
  const runner: CommandRunner = async () => ({
    code: 0,
    stdout: '{"forgotten": false, "reason": "escrowed by a pending ticket"}\n',
    stderr: "",
  });
  const client = new LedgerClient(SETTINGS, runner);
  assert.deepEqual(await client.forget("e1"), {
    forgotten: false,
    reason: "escrowed by a pending ticket",
  });
});
