/**
 * Config shape + validation for the memory-darwin plugin.
 *
 * Pure module: no OpenClaw imports, no I/O. The memoryPath default depends on
 * the host state dir, so it is injected by the caller.
 */

export type DarwinMemoryConfig = {
  /** Executable that provides the darwin-memo CLI (name on PATH or absolute path). */
  command: string;
  /** Ledger file; created by darwin-memo on first use. */
  memoryPath: string;
  /** resource_scale passed to every ledger call (scales settle deltas). */
  resourceScale: number;
  /** Delta applied to every open ticket when agent_end reports success=true. */
  successDelta: number;
  /** Delta applied to every open ticket when agent_end reports success=false. */
  failureDelta: number;
  /** Hours between background `ledger tick` upkeep runs; <= 0 disables the service. */
  tickIntervalHours: number;
  /**
   * Open tickets older than this are abandoned (settled at zero) rather
   * than settled with the current run's outcome: a ticket orphaned by a
   * run that died without agent_end must not inherit a later run's
   * measurement. <= 0 disables the staleness check.
   */
  maxTicketAgeHours: number;
  /** Timeout for each darwin-memo invocation, in milliseconds. */
  commandTimeoutMs: number;
};

export const CONFIG_DEFAULTS = {
  command: "darwin-memo",
  resourceScale: 1.0,
  successDelta: 1.0,
  failureDelta: -1.0,
  tickIntervalHours: 24,
  maxTicketAgeHours: 24,
  commandTimeoutMs: 15000,
} as const;

const KNOWN_KEYS = [
  "command",
  "memoryPath",
  "resourceScale",
  "successDelta",
  "failureDelta",
  "tickIntervalHours",
  "maxTicketAgeHours",
  "commandTimeoutMs",
] as const;

/** Inline JSON Schema — kept in sync with openclaw.plugin.json#configSchema. */
export const CONFIG_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    command: { type: "string" },
    memoryPath: { type: "string" },
    resourceScale: { type: "number" },
    successDelta: { type: "number" },
    failureDelta: { type: "number" },
    tickIntervalHours: { type: "number" },
    maxTicketAgeHours: { type: "number" },
    commandTimeoutMs: { type: "number", minimum: 1 },
  },
} as const;

export type ConfigResult =
  | { ok: true; value: DarwinMemoryConfig }
  | { ok: false; errors: string[] };

/**
 * Validate the raw plugins.entries["memory-darwin"].config blob and apply
 * defaults. `defaultMemoryPath` is the stateDir-derived fallback ledger path.
 */
export function resolveConfig(raw: unknown, defaultMemoryPath: string): ConfigResult {
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
    return { ok: false, errors: ["config must be a plain object"] };
  }
  const input = (raw ?? {}) as Record<string, unknown>;
  const errors: string[] = [];

  const known = new Set<string>(KNOWN_KEYS);
  for (const key of Object.keys(input)) {
    if (!known.has(key)) {
      errors.push(`unknown config key "${key}" (known keys: ${KNOWN_KEYS.join(", ")})`);
    }
  }

  const readString = (key: string, fallback: string): string => {
    const value = input[key];
    if (value === undefined) return fallback;
    if (typeof value !== "string" || value.trim() === "") {
      errors.push(`"${key}" must be a non-empty string`);
      return fallback;
    }
    return value;
  };

  const readNumber = (key: string, fallback: number, opts?: { min?: number }): number => {
    const value = input[key];
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      errors.push(`"${key}" must be a finite number`);
      return fallback;
    }
    if (opts?.min !== undefined && value < opts.min) {
      errors.push(`"${key}" must be >= ${opts.min}`);
      return fallback;
    }
    return value;
  };

  const value: DarwinMemoryConfig = {
    command: readString("command", CONFIG_DEFAULTS.command),
    memoryPath: readString("memoryPath", defaultMemoryPath),
    resourceScale: readNumber("resourceScale", CONFIG_DEFAULTS.resourceScale),
    successDelta: readNumber("successDelta", CONFIG_DEFAULTS.successDelta),
    failureDelta: readNumber("failureDelta", CONFIG_DEFAULTS.failureDelta),
    tickIntervalHours: readNumber("tickIntervalHours", CONFIG_DEFAULTS.tickIntervalHours),
    maxTicketAgeHours: readNumber("maxTicketAgeHours", CONFIG_DEFAULTS.maxTicketAgeHours),
    commandTimeoutMs: readNumber("commandTimeoutMs", CONFIG_DEFAULTS.commandTimeoutMs, { min: 1 }),
  };

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value };
}
