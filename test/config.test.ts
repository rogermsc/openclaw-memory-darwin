import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveConfig, CONFIG_DEFAULTS } from "../src/config.ts";

const DEFAULT_PATH = "/state/memory/darwin/memory.json";

test("empty config gets all defaults", () => {
  const result = resolveConfig(undefined, DEFAULT_PATH);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, {
    command: CONFIG_DEFAULTS.command,
    memoryPath: DEFAULT_PATH,
    resourceScale: 1.0,
    successDelta: 1.0,
    failureDelta: -1.0,
    tickIntervalHours: 24,
    maxTicketAgeHours: 24,
    commandTimeoutMs: 15000,
  });
});

test("explicit values override defaults", () => {
  const result = resolveConfig(
    {
      command: "/usr/local/bin/darwin-memo",
      memoryPath: "/tmp/m.json",
      resourceScale: 2.5,
      successDelta: 0.5,
      failureDelta: -2,
      tickIntervalHours: 0,
      commandTimeoutMs: 30000,
    },
    DEFAULT_PATH,
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.command, "/usr/local/bin/darwin-memo");
  assert.equal(result.value.memoryPath, "/tmp/m.json");
  assert.equal(result.value.resourceScale, 2.5);
  assert.equal(result.value.tickIntervalHours, 0);
});

test("unknown keys are rejected with a friendly error", () => {
  const result = resolveConfig({ comand: "typo" }, DEFAULT_PATH);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /unknown config key "comand"/);
  assert.match(result.errors[0], /known keys/);
});

test("wrong types are rejected", () => {
  const result = resolveConfig(
    { command: 7, resourceScale: "high", commandTimeoutMs: -5 },
    DEFAULT_PATH,
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.errors.length, 3);
  assert.match(result.errors[0], /"command" must be a non-empty string/);
  assert.match(result.errors[1], /"resourceScale" must be a finite number/);
  assert.match(result.errors[2], /"commandTimeoutMs" must be >= 1/);
});

test("non-object config is rejected", () => {
  const result = resolveConfig([1, 2], DEFAULT_PATH);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.errors, ["config must be a plain object"]);
});

test("NaN and Infinity are rejected", () => {
  const result = resolveConfig({ successDelta: Number.NaN, failureDelta: Infinity }, DEFAULT_PATH);
  assert.equal(result.ok, false);
});
