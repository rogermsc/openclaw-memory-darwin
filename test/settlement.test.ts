import { test } from "node:test";
import assert from "node:assert/strict";

import { planSettlement, sessionKeyOf } from "../src/settlement.ts";

const DELTAS = { successDelta: 1.0, failureDelta: -1.0 };

test("success maps to successDelta", () => {
  const plan = planSettlement({ success: true, durationMs: 1234 }, DELTAS);
  assert.equal(plan.delta, 1.0);
  assert.equal(plan.detail, "agent_end success=true durationMs=1234");
});

test("failure maps to failureDelta and includes the error", () => {
  const plan = planSettlement(
    { success: false, durationMs: 500.7, error: "tool exploded\nbadly" },
    DELTAS,
  );
  assert.equal(plan.delta, -1.0);
  assert.equal(plan.detail, "agent_end success=false durationMs=501 error=tool exploded badly");
});

test("custom deltas are respected", () => {
  const plan = planSettlement({ success: false }, { successDelta: 0.25, failureDelta: -3 });
  assert.equal(plan.delta, -3);
  assert.equal(plan.detail, "agent_end success=false");
});

test("missing durationMs and error are omitted from detail", () => {
  const plan = planSettlement({ success: true }, DELTAS);
  assert.equal(plan.detail, "agent_end success=true");
});

test("long errors are truncated to a single line", () => {
  const plan = planSettlement({ success: false, error: "x".repeat(500) }, DELTAS);
  assert.ok(plan.detail.length < 260);
  assert.ok(plan.detail.endsWith("..."));
  assert.ok(!plan.detail.includes("\n"));
});

test("sessionKeyOf prefers sessionKey, then sessionId, then agentId, then global", () => {
  assert.equal(sessionKeyOf({ sessionKey: "k", sessionId: "s", agentId: "a" }), "k");
  assert.equal(sessionKeyOf({ sessionId: "s", agentId: "a" }), "s");
  assert.equal(sessionKeyOf({ agentId: "a" }), "a");
  assert.equal(sessionKeyOf({}), "global");
  assert.equal(sessionKeyOf(undefined), "global");
});
