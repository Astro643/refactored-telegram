// Subagent ("helper") support. Helpers are chosen by the MODEL, never the runner: a "delegate"
// turn hands a self-contained research brief to a nested agent loop. The helper gets its own
// context, may add follow-up reads inside a small turn budget, and returns a short findings
// summary — so the parent spends fewer turns and less context on bulky research.
//
// Restrictions (the "Trial gets a restricted version" part):
// - Only full-access runs (Trial or the operator key) ever spawn; Free runs get a refusal.
// - Helpers only ever call PARALLEL_SAFE_TOOLS — pure reads, so no approval can ever be needed inside.
// - Per-run cap and per-day cap, a small turn budget, and depth 1: a helper's loop cannot spawn helpers.
// - If the helper cannot produce a summary (model error, turn budget exhausted), the caller reports
//   the failure in-band and the parent continues with its own tools.

import { PARALLEL_SAFE_TOOLS } from "./tool-rules.ts";
import type { AgentToolCall } from "./agent-tools.ts";

export const SUBAGENT_TOOLS = PARALLEL_SAFE_TOOLS;

export function isSubagentTool(tool: string): boolean {
  return SUBAGENT_TOOLS.has(tool);
}

// What a helper may actually call: the read-only research set plus the sandbox
// tools. sandbox_exec runs in the run's isolated Modal sandbox (no secrets, no
// Discord writes possible) and sandbox_browse only reads pages — neither can
// change anything outside the run, so no approval is needed inside a helper.
// Writes, sends, deletes, http_request and composio_execute stay parent-only.
export const HELPER_TOOLS = new Set([...PARALLEL_SAFE_TOOLS, "sandbox_exec", "sandbox_browse"]);

export function isHelperTool(tool: string): boolean {
  return HELPER_TOOLS.has(tool);
}

const envInt = (name: string, fallback: number) => {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
};

// A cluster smaller than this is cheaper as a plain parallel batch — the helper's extra model turns
// only pay off when there is real research to consolidate.
export const SUBAGENT_MIN_STEPS = envInt("SUBAGENT_MIN_STEPS", 3);
// Most assigned calls one helper carries; longer runs are split across iterations.
export const SUBAGENT_MAX_CALLS = envInt("SUBAGENT_MAX_CALLS", 6);
// Turn budget inside the helper loop (each turn is one model call).
export const SUBAGENT_MAX_TURNS = envInt("SUBAGENT_MAX_TURNS", 6);
// Caps: helpers per run, and per user per day. Both env-tunable like the other tier limits.
export const SUBAGENT_MAX_PER_RUN = envInt("SUBAGENT_MAX_PER_RUN", 2);
export const SUBAGENT_DAILY_LIMIT = envInt("TRIAL_SUBAGENTS_PER_DAY", 20);

// How the helper sees its job: the parent's goal, the exact calls to make (arguments are already
// resolved — IDs included), and permission to add follow-up reads before summarizing.
export function subagentBrief(planPrompt: string, calls: AgentToolCall[]): string {
  const assigned = calls
    .map((c) => `${c.tool} — ${c.label} — ${JSON.stringify(c.arguments)}`)
    .join("\n");
  return [
    "You are a subagent inside a Controller run. The main agent handed you one research job.",
    "",
    `Overall goal: ${planPrompt}`,
    "",
    "Make these lookups first (the arguments are already resolved, use them exactly):",
    assigned,
    "",
    "Rules: only read-only tools — discord_get_guild, discord_list_channels, discord_list_roles, discord_list_members, discord_read_messages, sandbox_web_search. Never change anything. If a lookup's result suggests an obvious follow-up read that answers the goal better, you may make up to a few extra reads.",
    'When done, finish with {"type":"final","answer": ...} — a concise summary of the findings (names, IDs, key facts the main agent needs), under 1200 characters. No prose outside the JSON.',
  ].join("\n");
}

// Same helper contract as subagentBrief, but the job comes from the model's own
// "delegate" turn instead of a runner-picked call cluster:
// the instruction is a self-contained research brief, not pre-resolved calls.
export function subagentDelegateBrief(planPrompt: string, instruction: string): string {
  return [
    "You are a subagent inside a Controller run. The main agent handed you one research job.",
    "",
    `Overall goal: ${planPrompt}`,
    "",
    `Job: ${instruction}`,
    "",
    "Rules: use only tools listed as available in your system instructions. Use research and inspection tools only; never send, edit, delete or change anything. Web search and research do not require Browser. Run the lookups the job needs, then finish.",
    'When done, finish with {"type":"final","answer": ...} — a concise summary of the findings the main agent needs (names, IDs, key facts), under 1200 characters. No prose outside the JSON.',
  ].join("\n");
}

export function subagentLabel(calls: AgentToolCall[]): string {
  const tools = [...new Set(calls.map((c) => c.tool))];
  const names = tools.map((t) => t.replace(/^discord_/, "").replace(/^sandbox_/, "").replace(/_/g, " "));
  return `Subagents: ${names.join(", ")} (${calls.length} lookups)`;
}

// Daily counter key — one row per user per UTC day in goal_kv, same store the sandbox warm keys use.
export function subagentDailyKey(userId: string, now = new Date()): string {
  return `subagents:${userId}:${now.toISOString().slice(0, 10)}`;
}
