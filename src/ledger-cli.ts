/**
 * Shell-out client for the darwin-memo `ledger` subcommands.
 *
 * Pure module: the actual process runner is injected, so this is testable
 * without OpenClaw and reusable from plain Node scripts.
 *
 * Every ledger operation prints exactly one JSON object to stdout:
 *   decide "q"                  -> {"answer", "ticket_id", "silent"}
 *   settle TICKET DELTA         -> {"settled": bool}
 *   abandon TICKET              -> {"abandoned": bool}
 *   add "q" "a" [--source S]    -> {"entry_id": "..."}
 *   forget ENTRY_ID             -> {"forgotten": bool}
 *   tick [--expire-after N]     -> {"tick", "population", "deaths", ...}
 *   stats                       -> {"alive", "graveyard", "pending_tickets", ...}
 */

export type RunResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Optional termination reason ("exit" | "timeout" | ...), as reported by the host runner. */
  termination?: string;
};

export type CommandRunner = (argv: string[], timeoutMs: number) => Promise<RunResult>;

export type LedgerSettings = {
  command: string;
  memoryPath: string;
  resourceScale: number;
  commandTimeoutMs: number;
};

export type DecideOutcome = {
  answer: string | null;
  ticketId: string | null;
  silent: boolean;
};

/** Build the argv for one ledger subcommand invocation. */
export function buildLedgerArgv(settings: LedgerSettings, sub: string[]): string[] {
  return [
    settings.command,
    "ledger",
    settings.memoryPath,
    "--scale",
    String(settings.resourceScale),
    ...sub,
  ];
}

/** Last `max` characters of a string, single-lined, for error messages. */
export function tailOf(text: string, max = 400): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `...${flat.slice(-max)}`;
}

/**
 * Parse the last JSON-object line of stdout (defensive: warnings or stray
 * output before the JSON line are ignored; scans backwards for the first
 * line that parses to an object).
 */
export function parseLastJsonLine(stdout: string): Record<string, unknown> {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // keep scanning backwards
    }
  }
  throw new Error(`darwin-memo did not print a JSON object (stdout: ${tailOf(stdout, 200) || "<empty>"})`);
}

export class LedgerClient {
  private readonly settings: LedgerSettings;
  private readonly run: CommandRunner;
  /** Tail of the invocation chain; see exec(). */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(settings: LedgerSettings, run: CommandRunner) {
    this.settings = settings;
    this.run = run;
  }

  /**
   * One invocation at a time: the CLI documents that concurrent runs
   * against one ledger file are last-writer-wins (no locking), so
   * concurrent tool calls or a tick racing a settlement would silently
   * drop writes. Chaining on a private queue serializes every operation
   * issued through this client.
   */
  private exec(sub: string[]): Promise<Record<string, unknown>> {
    const next = this.queue.then(() => this.execNow(sub));
    // Failures must not poison the chain for the next caller.
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async execNow(sub: string[]): Promise<Record<string, unknown>> {
    const argv = buildLedgerArgv(this.settings, sub);
    let result: RunResult;
    try {
      result = await this.run(argv, this.settings.commandTimeoutMs);
    } catch (err) {
      throw new Error(`failed to run ${this.settings.command}: ${String(err)}`);
    }
    if (result.termination === "timeout" || result.termination === "no-output-timeout") {
      throw new Error(`darwin-memo timed out after ${this.settings.commandTimeoutMs}ms`);
    }
    if (result.code !== 0) {
      throw new Error(
        `darwin-memo exited with code ${result.code ?? "null"}: ${tailOf(result.stderr || result.stdout) || "<no output>"}`,
      );
    }
    return parseLastJsonLine(result.stdout);
  }

  /** Answer a query and open a ticket. ticketId is null when memory is silent. */
  async decide(query: string): Promise<DecideOutcome> {
    const out = await this.exec(["decide", "--", query]);
    const answer = typeof out.answer === "string" ? out.answer : null;
    const ticketId = typeof out.ticket_id === "string" ? out.ticket_id : null;
    return { answer, ticketId, silent: out.silent === true || ticketId === null };
  }

  /** Report a ticket's measured outcome. */
  async settle(ticketId: string, delta: number, detail?: string): Promise<{ settled: boolean }> {
    // Options before "--", positionals after: argparse on Python < 3.14
    // rejects exponent-form negatives like -1e-7 (String(-0.0000001))
    // as positionals unless they follow the "--" separator.
    const sub = ["settle"];
    if (detail) sub.push("--detail", detail);
    sub.push("--", ticketId, String(delta));
    const out = await this.exec(sub);
    return { settled: out.settled === true };
  }

  /** Release a ticket never acted on. */
  async abandon(ticketId: string): Promise<{ abandoned: boolean }> {
    const out = await this.exec(["abandon", "--", ticketId]);
    return { abandoned: out.abandoned === true };
  }

  /** Write a new entry at spawn energy. */
  async add(question: string, answer: string, source?: string): Promise<{ entryId: string }> {
    const sub = ["add"];
    if (source) sub.push("--source", source);
    sub.push("--", question, answer);
    const out = await this.exec(sub);
    return { entryId: typeof out.entry_id === "string" ? out.entry_id : "" };
  }

  /** Bury an entry by id. `reason` distinguishes escrow refusals. */
  async forget(entryId: string): Promise<{ forgotten: boolean; reason?: string }> {
    const out = await this.exec(["forget", "--", entryId]);
    return {
      forgotten: out.forgotten === true,
      ...(typeof out.reason === "string" ? { reason: out.reason } : {}),
    };
  }

  /** Upkeep, deaths, consolidation, expiry. */
  async tick(expireAfter?: number): Promise<Record<string, unknown>> {
    const sub = ["tick"];
    if (expireAfter !== undefined) sub.push("--expire-after", String(expireAfter));
    return this.exec(sub);
  }

  /** Population overview. */
  async stats(): Promise<Record<string, unknown>> {
    return this.exec(["stats"]);
  }
}
