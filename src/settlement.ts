/**
 * Outcome -> settlement mapping for agent_end events. Pure module.
 */

export type AgentEndEvent = {
  messages?: unknown[];
  success: boolean;
  error?: string;
  durationMs?: number;
};

export type SettlementDeltas = {
  successDelta: number;
  failureDelta: number;
};

export type SettlementPlan = {
  delta: number;
  detail: string;
};

/** Session correlation key: agent_end carries no runId on this host version. */
export function sessionKeyOf(ctx?: {
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
}): string {
  return ctx?.sessionKey ?? ctx?.sessionId ?? ctx?.agentId ?? "global";
}

function singleLine(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}...`;
}

/** Map a measured run outcome to the delta + detail applied to every open ticket. */
export function planSettlement(event: AgentEndEvent, deltas: SettlementDeltas): SettlementPlan {
  const delta = event.success ? deltas.successDelta : deltas.failureDelta;
  const parts = [`agent_end success=${event.success}`];
  if (typeof event.durationMs === "number" && Number.isFinite(event.durationMs)) {
    parts.push(`durationMs=${Math.round(event.durationMs)}`);
  }
  if (typeof event.error === "string" && event.error.trim() !== "") {
    parts.push(`error=${singleLine(event.error)}`);
  }
  return { delta, detail: parts.join(" ") };
}
