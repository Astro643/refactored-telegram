import { clientEntry, css, on, ref } from "remix/component"
import type { Handle } from "remix/component"

import { api, reason, store } from "./client.ts"
import { chatReply } from "../lib/replies.ts"
import { uploadLimitBytes } from "../lib/upload-limits.ts"
import { CONSOLE_PATH } from "./paths.ts"

const LABELS: Record<string, string> = {
  processing: "Running",
  running: "Running",
  awaiting_approval: "Approval required",
  cancelled: "Cancelled",
  completed: "Completed",
  failed: "Failed",
  stalled: "No response",
  unknown: "Expired",
}
// "stalled" and "unknown" are set by the Console itself: a request that stays unfinished for over a day,
// or one the server no longer has a record of.
const FINAL = new Set(["cancelled", "completed", "failed", "unknown", "stalled"])

const STORE_KEY = "console_history_v2"
const CHAT_KEY = "console_chat_v1"
const MODE_KEY = "console_mode_v1"
const TOOLS_KEY = "console_tools_off_v1"
const MAX_CHAT_ITEMS = 40
const MAX_ITEMS = 50
const POLL_MS = 1500
const SLOW_POLL_MS = 10_000
const SESSION_RETRY_MS = 30_000
const GIVE_UP_MS = 26 * 60 * 60 * 1000
const SLOW_API_MS = 45_000
// With a healthy event stream the status endpoint is only a safety net, so ask it rarely.
const STREAM_SAFETY_POLL_MS = 30_000
const STREAM_RETRY_MS = 5_000

interface RunStep {
  tool: string
  label: string
  index: number
  state: "done" | "active" | "failed" | "waiting"
  at?: number
  ms?: number
}

interface RunOutput {
  id: string
  name: string
  size: number
}

interface OpItem {
  id: string
  prompt: string
  ts: number
  status: string
  note: string
  approval?: { approval_token: string; label?: string; tool?: string }
  approvalPending?: boolean
  // Live progress from the event stream: what the run is doing right now, and how many steps have finished.
  // Never saved; it is only meaningful while the page is open.
  live?: string
  stepsDone?: number
  runSteps?: RunStep[]
  outputs?: RunOutput[]
}

const mergeRunStep = (steps: RunStep[] | undefined, next: RunStep): RunStep[] => {
  const list = [...(steps ?? [])]
  const i = list.findIndex((s) => s.index === next.index)
  if (i >= 0) list[i] = { ...list[i], ...next }
  else list.push(next)
  return list.sort((a, b) => a.index - b.index)
}

type Mode = "chat" | "task"

// Capability toggles in the "+" menu. Everything is on until the person turns it off; the list of switched-off ids
// travels with each preview request and the server keeps those tools out of the plan. Browser, deep research and
// subagents are Trial-only; Code maps to sandbox_exec, which is available on Free with server-enforced limits.
type ToolId = "browser" | "web_search" | "research" | "code" | "subagents"
const TOOL_ITEMS: { id: ToolId; label: string; trialOnly: boolean; icon: string[] }[] = [
  { id: "browser", label: "Browser", trialOnly: true, icon: ["M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z", "M3 9.5h18", "M6.5 7.25h.01", "M9 7.25h.01"] },
  { id: "web_search", label: "Web search", trialOnly: false, icon: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M3 12h18", "M12 3c2.6 2.4 4 5.5 4 9s-1.4 6.6-4 9c-2.6-2.4-4-5.5-4-9s1.4-6.6 4-9z"] },
  { id: "research", label: "Deep research", trialOnly: true, icon: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M15.8 8.2l-1.9 5.7-5.7 1.9 1.9-5.7z"] },
  { id: "code", label: "Code", trialOnly: false, icon: ["M8 8l-4 4 4 4", "M16 8l4 4-4 4", "M13.5 6l-3 12"] },
  { id: "subagents", label: "Subagents", trialOnly: true, icon: ["M12 12v7", "M6 7v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7", "M6 4.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z", "M18 4.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z", "M12 17.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z"] },
]

interface ConnectorItem {
  slug: string
  name: string
  connected: boolean
  common: boolean
  noAuth: boolean
  available: boolean
}
interface RunSession {
  id: string
  prompt: string
  status: string
  kind: string
  ts: number
}
interface Attachment {
  id: string
  name: string
  size: number
}
const MAX_ATTACH = 5
const fmtSize = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${Math.round(n / (1024 * 1024))} MB`
const TOOL_IDS = new Set<string>(TOOL_ITEMS.map((t) => t.id))

interface ChatMsg {
  role: "user" | "assistant"
  text: string
  started?: boolean
}

interface DiscordStatus {
  connected: boolean
  configured: boolean
  guild?: { id: string; name: string } | null
  invite_url?: string | null
}

interface PreviewData {
  complete?: boolean
  incomplete?: boolean
  question?: string
  summary?: string
  agent_plan?: Record<string, unknown>
  scheduled?: ScheduleItem
}

interface ScheduleItem {
  id: string
  prompt: string
  kind: string
  run_at: string
  weekday: number | null
  tz: string
  next_run_at: string
  last_run_at?: string | null
}

const DAY_LABELS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

const scheduleWhen = (s: { kind: string; run_at: string; weekday: number | null }) =>
  `${s.kind === "weekly" && s.weekday !== null ? `Every ${DAY_LABELS[s.weekday]}` : "Every day"} at ${s.run_at}`

// Poll fast while a request is fresh, then back off. A long-running request does not need a call every 1.5s.
const pollDelay = (item: OpItem, now: number) => {
  const age = now - item.ts
  return age < 30_000 ? 0 : age < 5 * 60_000 ? 5000 : SLOW_POLL_MS
}

const stamp = (ts: number) => {
  const date = new Date(ts)
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  return date.toDateString() === new Date().toDateString()
    ? time
    : date.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + time
}

const paletteStyle = css({
  "@keyframes cp-in": {
    from: { opacity: "0", transform: "translateY(-8px) scale(.985)" },
    to: { opacity: "1", transform: "none" },
  },
  position: "fixed",
  inset: 0,
  zIndex: 90,
  display: "flex",
  justifyContent: "center",
  alignItems: "flex-start",
  padding: "12vh 16px 16px",
  background: "rgba(0,0,0,.32)",
  backdropFilter: "blur(3px)",
  opacity: 0,
  visibility: "hidden",
  pointerEvents: "none",
  transition: "opacity .16s ease,visibility 0s linear .16s",
  "&.open": { opacity: 1, visibility: "visible", pointerEvents: "auto", transitionDelay: "0s" },
  "& .cp-panel": {
    width: "min(860px,100%)",
    maxHeight: "min(640px,78dvh)",
    display: "flex",
    flexDirection: "column",
    background: "var(--surface)",
    border: "1px solid var(--border)",
    borderRadius: "16px",
    boxShadow: "0 30px 90px -24px rgba(0,0,0,.4),0 0 0 1px rgba(0,0,0,.03)",
    overflow: "hidden",
    letterSpacing: "-.011em",
  },
  "&.open .cp-panel": { animation: "cp-in .18s cubic-bezier(.2,.8,.2,1)" },
  "& .cp-head": {
    flex: "none",
    display: "flex",
    alignItems: "center",
    gap: "12px",
    padding: "6px 14px 6px 14px",
    borderBottom: "1px solid var(--border-soft)",
  },
  "& .cp-plus-wrap": { position: "relative", flex: "none" },
  "& .cp-plus": {
    width: "34px",
    height: "34px",
    borderRadius: "10px",
    border: "1px solid var(--border-soft)",
    padding: 0,
    cursor: "pointer",
    display: "grid",
    placeItems: "center",
    color: "var(--ink-2)",
    background: "var(--canvas)",
    transition: "background .15s ease,color .15s ease,transform .15s ease",
  },
  "& .cp-plus svg": { width: "16px", height: "16px", display: "block", transition: "transform .18s ease" },
  "& .cp-plus:hover, & .cp-plus[aria-expanded=true]": { background: "var(--accent-soft)", color: "var(--ink)" },
  "& .cp-plus[aria-expanded=true] svg": { transform: "rotate(45deg)" },
  "@keyframes cp-menu-in": {
    from: { opacity: "0", transform: "translateY(-4px) scale(.98)" },
    to: { opacity: "1", transform: "none" },
  },
  "& .cp-menu": {
    position: "absolute",
    top: "calc(100% + 10px)",
    left: 0,
    zIndex: 5,
    width: "250px",
    padding: "6px",
    background: "var(--surface)",
    border: "1px solid var(--border)",
    borderRadius: "14px",
    boxShadow: "0 18px 44px -14px rgba(0,0,0,.28),0 0 0 1px rgba(0,0,0,.03)",
    transformOrigin: "top left",
    animation: "cp-menu-in .14s cubic-bezier(.2,.8,.2,1)",
    letterSpacing: "-.011em",
  },
  "& .cp-menu.wide": { width: "300px" },
  "& .cp-file-input": { display: "none" },
  "& .cp-conn-list": { maxHeight: "292px", overflowY: "auto", padding: "0 2px" },
  "& .cp-conn-search": {
    width: "100%",
    margin: "2px 0 8px",
    padding: "8px 10px",
    color: "var(--ink)",
    background: "var(--canvas)",
    border: "1px solid var(--border-soft)",
    borderRadius: "8px",
    outline: "none",
    font: "400 12.5px var(--sans)",
  },
  "& .cp-conn-search::placeholder": { color: "var(--faint)" },
  "& .cp-conn-group": { margin: "8px 8px 3px", color: "var(--faint)", font: "500 10px var(--sans)", textTransform: "uppercase", letterSpacing: ".08em" },
  "& .cp-conn-empty": { margin: 0, padding: "10px", color: "var(--faint)", font: "400 12px var(--sans)" },
  "& .cp-conn": { display: "flex", alignItems: "center", gap: "11px", padding: "7px 8px", borderRadius: "9px", font: "400 14.5px var(--sans)", color: "var(--ink)" },
  "& .cp-conn:hover": { background: "#F5F5F5" },
  "& .cp-conn-ic": {
    flex: "none",
    width: "26px",
    height: "26px",
    display: "grid",
    placeItems: "center",
    borderRadius: "7px",
    background: "var(--canvas)",
    border: "1px solid var(--border-soft)",
    font: "600 12.5px var(--sans)",
    color: "var(--ink-2)",
  },
  "& .cp-conn-name": { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  "& .cp-conn-btn": {
    flex: "none",
    padding: "4px 11px",
    borderRadius: "999px",
    border: "1px solid var(--border)",
    font: "500 12.5px var(--sans)",
    color: "var(--ink)",
    textDecoration: "none",
    background: "var(--surface)",
    cursor: "pointer",
  },
  "& .cp-conn-btn:hover": { background: "var(--accent-soft)" },
  "& .cp-conn-on": { flex: "none", display: "inline-flex", alignItems: "center", gap: "4px", font: "500 12.5px var(--sans)", color: "var(--emerald)" },
  "& .cp-conn-on svg": { width: "13px", height: "13px" },
  "& .cp-conn-lock": { flex: "none", font: "500 12px var(--sans)", color: "var(--faint)" },
  "& .cp-menu-note": { margin: 0, padding: "10px", font: "400 13.5px var(--sans)", color: "var(--muted)" },
  "& .cp-back svg": { width: "16px", height: "16px" },
  "& .cp-files": { display: "flex", flexWrap: "wrap", gap: "6px", padding: "8px 14px 0" },
  "& .cp-file": {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    maxWidth: "100%",
    padding: "4px 6px 4px 9px",
    borderRadius: "9px",
    background: "var(--canvas)",
    border: "1px solid var(--border-soft)",
    font: "400 13px var(--sans)",
    color: "var(--ink-2)",
  },
  "& .cp-file.busy": { color: "var(--muted)" },
  "& .cp-file svg": { flex: "none", width: "14px", height: "14px", color: "var(--muted)" },
  "& .cp-file-name": { minWidth: 0, maxWidth: "180px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  "& .cp-file-size": { flex: "none", color: "var(--faint)", fontSize: "12px" },
  "& .cp-file-x": { flex: "none", width: "20px", height: "20px", display: "grid", placeItems: "center", border: 0, padding: 0, borderRadius: "6px", background: "transparent", color: "var(--muted)", cursor: "pointer" },
  "& .cp-file-x:hover": { background: "var(--accent-soft)", color: "var(--ink)" },
  "& .cp-file-x svg": { width: "11px", height: "11px", color: "inherit" },
  "& .cp-menu hr": { margin: "6px 10px", border: 0, borderTop: "1px solid var(--border-soft)" },
  "& .cp-item": {
    display: "flex",
    alignItems: "center",
    gap: "12px",
    width: "100%",
    margin: 0,
    padding: "10px",
    font: "400 14.5px var(--sans)",
    letterSpacing: "inherit",
    textAlign: "left",
    textDecoration: "none",
    color: "var(--ink)",
    background: "transparent",
    border: 0,
    borderRadius: "9px",
    cursor: "pointer",
  },
  "& .cp-item:hover, & .cp-item:focus-visible": { background: "#F5F5F5" },
  "& .cp-item svg": { flex: "none", width: "18px", height: "18px", color: "var(--muted)" },
  "& .cp-item span": { flex: 1, minWidth: 0 },
  "& .cp-item .cp-check": { width: "17px", height: "17px", color: "var(--emerald)", opacity: 0 },
  "& .cp-item[aria-checked=true] .cp-check": { opacity: 1 },
  "& .cp-item .cp-chev": { width: "16px", height: "16px", color: "var(--faint)" },
  "& .cp-input": {
    flex: 1,
    minWidth: 0,
    font: "400 17px var(--sans)",
    letterSpacing: "inherit",
    color: "var(--ink)",
    background: "transparent",
    border: 0,
    outline: "none",
    padding: "16px 0 16px 2px",
  },
  "& .cp-input::placeholder": { color: "var(--faint)" },
  "& .cp-keys": { display: "flex", alignItems: "center", gap: "8px" },
  "& .cp-go": {
    width: "34px",
    height: "34px",
    borderRadius: "10px",
    border: 0,
    padding: 0,
    cursor: "pointer",
    display: "grid",
    placeItems: "center",
    color: "var(--faint)",
    background: "#F2F2F2",
    transition: "background .15s ease,color .15s ease",
  },
  "& .cp-go svg": { width: "16px", height: "16px", display: "block" },
  "& .cp-head.ready .cp-go": { color: "#fff", background: "var(--btn)" },
  "& .cp-head.ready .cp-go:hover": { background: "#000" },
  "& .cp-go:disabled": { opacity: ".5", cursor: "progress" },
  "& .cp-esc": {
    font: "500 12px var(--mono)",
    color: "var(--muted)",
    background: "var(--surface)",
    border: "1px solid var(--border)",
    borderRadius: "6px",
    padding: "6px 8px",
    cursor: "pointer",
  },
  "& a.cp-esc": { textDecoration: "none" },
  "& .cp-esc:hover": { color: "var(--ink)", background: "#F5F5F5" },
  "& .cp-hint": { flex: "none", margin: 0, padding: 0, fontSize: "13px", color: "var(--muted)", maxHeight: 0, overflow: "hidden" },
  "& .cp-hint.on": { padding: "10px 24px", maxHeight: "80px", borderBottom: "1px solid var(--border-soft)" },
  "& .cp-hint.err": { color: "var(--rose)" },
  "& .cp-list": { flex: 1, minHeight: "300px", overflow: "auto", padding: "6px 8px 10px" },
  "& .cp-top": {
    flex: "none",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    padding: "10px 14px 10px 16px",
    borderBottom: "1px solid var(--border-soft)",
  },
  "& .cp-tabs": {
    display: "inline-flex",
    gap: "2px",
    padding: "3px",
    background: "var(--canvas)",
    border: "1px solid var(--border-soft)",
    borderRadius: "11px",
  },
  "& .cp-tab": {
    display: "inline-flex",
    alignItems: "center",
    gap: "7px",
    font: "500 13px var(--sans)",
    letterSpacing: "0",
    color: "var(--muted)",
    background: "transparent",
    border: 0,
    borderRadius: "8px",
    padding: "7px 16px",
    cursor: "pointer",
    transition: "color .15s ease,background .15s ease",
  },
  "& .cp-tab:hover": { color: "var(--ink)" },
  "& .cp-tab[aria-selected=true]": { color: "var(--ink)", background: "var(--surface)", boxShadow: "0 1px 2px rgba(0,0,0,.08)" },
  "& .cp-dot": { width: "6px", height: "6px", borderRadius: "50%", background: "var(--emerald)" },
  "& .cp-chat": { display: "flex", flexDirection: "column", gap: "14px", padding: "14px 16px 8px" },
  "& .cp-msg": { maxWidth: "86%", fontSize: "15px", lineHeight: 1.55, wordBreak: "break-word", whiteSpace: "pre-wrap" },
  "& .cp-msg.user": {
    alignSelf: "flex-end",
    color: "var(--ink)",
    background: "var(--canvas)",
    border: "1px solid var(--border-soft)",
    borderRadius: "14px 14px 4px 14px",
    padding: "9px 14px",
  },
  "& .cp-msg.bot": { alignSelf: "flex-start", color: "var(--ink)" },
  "& .cp-msg.typing": { color: "var(--faint)" },
  "& .cp-started": {
    display: "inline-flex",
    alignItems: "center",
    gap: "8px",
    marginTop: "10px",
    font: "500 12px var(--sans)",
    color: "var(--ink-2)",
    background: "var(--canvas)",
    border: "1px solid var(--border-soft)",
    borderRadius: "999px",
    padding: "6px 6px 6px 12px",
  },
  "& .cp-started button": {
    font: "500 12px var(--sans)",
    color: "#000",
    background: "var(--emerald)",
    border: 0,
    borderRadius: "999px",
    padding: "5px 11px",
    cursor: "pointer",
  },
  "& .cp-empty": { margin: 0, padding: "90px 24px", textAlign: "center", fontSize: "14px", color: "var(--faint)" },
  "& .cp-server": {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    margin: "6px 8px 0",
    padding: "10px 14px",
    fontSize: "13px",
    color: "var(--ink-2)",
    background: "var(--canvas)",
    border: "1px solid var(--border-soft)",
    borderRadius: "10px",
  },
  "& .cp-server .cp-dot": { flex: "none" },
  "& .cp-server b": { fontWeight: 600, color: "var(--ink)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  "& .cp-server button": {
    marginLeft: "auto",
    font: "500 12px var(--sans)",
    color: "var(--muted)",
    background: "transparent",
    border: 0,
    padding: "4px 6px",
    cursor: "pointer",
  },
  "& .cp-server button:hover": { color: "var(--rose)" },
  "& .cp-connect": { padding: "44px 28px 28px", maxWidth: "460px", margin: "0 auto", textAlign: "center" },
  "& .cp-connect h3": { margin: "0 0 8px", font: "600 18px var(--sans)", letterSpacing: "-.02em", color: "var(--ink)" },
  "& .cp-connect p": { margin: "0 0 22px", fontSize: "14px", lineHeight: 1.55, color: "var(--muted)" },
  "& .cp-connect code": { font: "500 13px var(--mono)", color: "var(--ink)", background: "var(--canvas)", border: "1px solid var(--border-soft)", borderRadius: "6px", padding: "1px 6px" },
  "& .cp-code-form": { display: "flex", gap: "8px", justifyContent: "center" },
  "& .cp-code": {
    width: "170px",
    font: "600 20px var(--mono)",
    letterSpacing: ".18em",
    textAlign: "center",
    textTransform: "uppercase",
    color: "var(--ink)",
    background: "var(--surface)",
    border: "1px solid var(--border)",
    borderRadius: "10px",
    padding: "11px 8px",
    outline: "none",
  },
  "& .cp-code::placeholder": { color: "var(--faint)", letterSpacing: ".18em" },
  "& .cp-code:focus": { borderColor: "var(--ink)" },
  "& .cp-code-go": {
    font: "500 14px var(--sans)",
    color: "#fff",
    background: "var(--btn)",
    border: 0,
    borderRadius: "10px",
    padding: "0 18px",
    cursor: "pointer",
  },
  "& .cp-code-go:disabled": { opacity: ".5", cursor: "progress" },
  "& .cp-code-err": { margin: "12px 0 0", fontSize: "13px", color: "var(--rose)" },
  "& .cp-connect .cp-sub": { margin: "20px 0 0", fontSize: "13px", color: "var(--muted)" },
  "& .cp-connect .cp-sub a": { color: "var(--ink)", textDecoration: "underline", textUnderlineOffset: "3px" },
  "& .cp-preview": { padding: "18px 24px 24px" },
  "& .cp-answered-by": { color: "var(--muted)", fontWeight: 400, fontSize: "12px" },
  "& .cp-preview-question": {
    margin: "0 0 14px",
    padding: "12px 14px",
    borderRadius: "10px",
    background: "#FFEBC7",
    color: "#8A4B04",
    fontSize: "14px",
  },
  "& .cp-preview-summary": { color: "var(--muted)", fontSize: "14px", margin: "0 0 18px" },
  "& .cp-preview-actions": { display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "20px" },
  "& .cp-preview-btn": {
    font: "500 13px var(--sans)",
    color: "var(--muted)",
    background: "transparent",
    border: "1px solid var(--border)",
    borderRadius: "999px",
    padding: "9px 14px",
    cursor: "pointer",
  },
  "& .cp-preview-run, & .op-approve": {
    color: "#000",
    background: "var(--emerald)",
    borderColor: "var(--emerald)",
  },
  "& .cp-preview-btn:disabled": { opacity: ".5", cursor: "progress" },
  "& .cp-label": { margin: 0, padding: "14px 16px 8px", font: "500 13px var(--sans)", color: "var(--faint)", letterSpacing: "0" },
  "& .cp-row": {
    display: "grid",
    gridTemplateColumns: "minmax(0,1fr) auto",
    gap: "12px",
    alignItems: "start",
    padding: "12px 16px",
    borderRadius: "10px",
    animation: "rise .3s cubic-bezier(.2,.7,.2,1) backwards",
  },
  "& .cp-row:hover": { background: "#F5F5F5" },
  "& .cp-row.selected": { background: "var(--canvas)", outline: "1px solid var(--border-soft)" },
  "& .cp-prompt": {
    fontSize: "15px",
    lineHeight: 1.45,
    color: "var(--ink)",
    wordBreak: "break-word",
    display: "-webkit-box",
    WebkitLineClamp: 3,
    WebkitBoxOrient: "vertical",
    overflow: "hidden",
  },
  "& .cp-meta": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", marginTop: "6px" },
  "& .op-time": { font: "500 11.5px var(--mono)", color: "var(--muted)", fontVariantNumeric: "tabular-nums" },
  "& .cp-note": {
    marginTop: "8px",
    fontFamily: "var(--mono)",
    fontSize: "12px",
    lineHeight: 1.7,
    color: "var(--ink-2)",
    background: "var(--canvas)",
    border: "1px solid var(--border-soft)",
    borderRadius: "10px",
    padding: "10px 12px",
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
  },
  "& .cp-output-files": { display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "8px" },
  "& .cp-output-file": {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    border: "1px solid var(--border)",
    borderRadius: "999px",
    padding: "6px 10px",
    color: "var(--ink-2)",
    font: "500 12px var(--sans)",
    textDecoration: "none",
  },
  "& .cp-output-file:hover": { background: "var(--canvas)", color: "var(--ink)" },
  "@keyframes cp-pulse": { "0%,100%": { opacity: ".35" }, "50%": { opacity: "1" } },
  "& .cp-live": {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    marginTop: "8px",
    font: "500 12.5px/1.4 var(--sans)",
    color: "var(--ink-2)",
  },
  "& .cp-live i": {
    flex: "none",
    width: "7px",
    height: "7px",
    borderRadius: "50%",
    background: "var(--accent, currentColor)",
    animation: "cp-pulse 1.1s ease-in-out infinite",
  },
  "& .cp-live span": { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  "@media (prefers-reduced-motion: reduce)": { "& .cp-live i": { animation: "none" } },
  "& .cp-side": { display: "flex", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap", gap: "8px" },
  "& .op-cancel": {
    font: "500 12px/1 var(--sans)",
    color: "var(--muted)",
    background: "transparent",
    border: "1px solid var(--border)",
    borderRadius: "999px",
    padding: "8px 12px",
    cursor: "pointer",
    transition: "color .15s ease,border-color .15s ease",
  },
  "& .op-cancel:hover": { color: "var(--rose)", borderColor: "var(--rose)" },
  "& .op-cancel:disabled": { opacity: ".5", cursor: "progress" },
  "& .cp-approval-label": { flex: "1 1 100%", color: "var(--amber)", fontSize: "12px" },
  "@media (max-width:640px)": {
    padding: "8vh 10px 10px",
    "& .cp-row": { gridTemplateColumns: "minmax(0,1fr)" },
    "& .cp-side": { justifyContent: "flex-start" },
  },
})

const drawerStyle = css({
  position: "fixed",
  top: 0,
  left: 0,
  zIndex: 110,
  width: "16px",
  height: "100dvh",
  pointerEvents: "auto",
  transition: "width .2s ease",
  "&.open": { width: "min(360px,100vw)" },
  "& .cp-drawer-edge": {
    position: "fixed",
    bottom: "22px",
    left: 0,
    width: "20px",
    height: "56px",
    display: "grid",
    placeItems: "center",
    padding: 0,
    color: "var(--muted)",
    background: "var(--surface)",
    border: "1px solid var(--border)",
    borderLeft: 0,
    borderRadius: "0 12px 12px 0",
    boxShadow: "0 4px 18px rgba(0,0,0,.12)",
    opacity: ".4",
    cursor: "pointer",
    pointerEvents: "auto",
    transition: "opacity .15s ease,transform .15s ease",
  },
  "& .cp-drawer-edge:hover, & .cp-drawer-edge:focus-visible": { width: "28px", opacity: "1", color: "var(--ink)" },
  "& .cp-drawer-edge svg": { width: "14px", height: "14px" },
  "&.open .cp-drawer-edge": { opacity: 0, pointerEvents: "none" },
  "& .cp-drawer-panel": {
    position: "absolute",
    inset: "0 auto 0 0",
    width: "min(340px,calc(100vw - 24px))",
    height: "100%",
    display: "flex",
    flexDirection: "column",
    background: "var(--surface)",
    borderRight: "1px solid var(--border)",
    boxShadow: "16px 0 48px rgba(0,0,0,.14)",
    transform: "translateX(-102%)",
    visibility: "hidden",
    transition: "transform .2s ease,visibility 0s linear .2s",
    letterSpacing: "-.011em",
  },
  "&.open .cp-drawer-panel": { transform: "translateX(0)", visibility: "visible", transitionDelay: "0s" },
  "& .cp-drawer-head": {
    flex: "none",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    padding: "18px 16px 14px",
    borderBottom: "1px solid var(--border-soft)",
  },
  "& .cp-drawer-title": { margin: 0, font: "600 15px var(--sans)", color: "var(--ink)" },
  "& .cp-drawer-close": {
    width: "30px",
    height: "30px",
    display: "grid",
    placeItems: "center",
    color: "var(--muted)",
    background: "transparent",
    border: 0,
    borderRadius: "8px",
    cursor: "pointer",
  },
  "& .cp-drawer-close:hover": { background: "var(--canvas)", color: "var(--ink)" },
  "& .cp-drawer-close svg": { width: "16px", height: "16px" },
  "& .cp-drawer-content": { flex: 1, minHeight: 0, overflowY: "auto", padding: "12px 10px 24px" },
  "& .cp-drawer-new": {
    width: "100%",
    display: "flex",
    alignItems: "center",
    gap: "10px",
    padding: "11px 12px",
    color: "var(--ink)",
    background: "var(--surface)",
    border: "1px solid var(--border)",
    borderRadius: "10px",
    font: "500 14px var(--sans)",
    textAlign: "left",
    cursor: "pointer",
  },
  "& .cp-drawer-new:hover": { background: "var(--canvas)" },
  "& .cp-drawer-new:disabled, & .cp-drawer-row:disabled": { opacity: ".55", cursor: "not-allowed" },
  "& .cp-drawer-new svg": { width: "17px", height: "17px", color: "var(--muted)" },
  "& .cp-drawer-note": { margin: "8px 3px 14px", color: "var(--faint)", font: "400 12px/1.5 var(--sans)" },
  "& .cp-drawer-search": {
    width: "100%",
    margin: "4px 0 12px",
    padding: "10px 12px",
    color: "var(--ink)",
    background: "var(--canvas)",
    border: "1px solid var(--border-soft)",
    borderRadius: "9px",
    outline: "none",
    font: "400 13px var(--sans)",
  },
  "& .cp-drawer-search:focus": { borderColor: "var(--border)" },
  "& .cp-drawer-search::placeholder": { color: "var(--faint)" },
  "& .cp-drawer-section": { marginTop: "14px" },
  "& .cp-drawer-section-head": {
    width: "100%",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "10px",
    padding: "9px 8px",
    color: "var(--ink-2)",
    background: "transparent",
    border: 0,
    borderRadius: "8px",
    font: "500 12px var(--sans)",
    textAlign: "left",
    cursor: "pointer",
  },
  "& .cp-drawer-section-head:hover": { background: "var(--canvas)" },
  "& .cp-drawer-count": { color: "var(--faint)", font: "500 11px var(--mono)" },
  "& .cp-drawer-group": { margin: "5px 8px 4px", color: "var(--faint)", font: "500 10px var(--sans)", textTransform: "uppercase", letterSpacing: ".08em" },
  "& .cp-drawer-row": {
    width: "100%",
    minWidth: 0,
    display: "flex",
    alignItems: "center",
    gap: "9px",
    padding: "8px",
    color: "var(--ink-2)",
    background: "transparent",
    border: 0,
    borderRadius: "8px",
    font: "400 13px var(--sans)",
    textAlign: "left",
    textDecoration: "none",
    cursor: "pointer",
  },
  "& .cp-drawer-row:hover, & .cp-drawer-row.selected": { background: "var(--canvas)", color: "var(--ink)" },
  "& .cp-drawer-row svg": { flex: "none", width: "15px", height: "15px", color: "var(--muted)" },
  "& .cp-drawer-row-label": { minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  "& .cp-drawer-row-meta": { flex: "none", color: "var(--faint)", font: "400 10px var(--mono)" },
  "& .cp-drawer-row-label small": { display: "block", marginTop: "3px", font: "400 10px/1.4 var(--sans)", color: "var(--faint)" },
  "& .cp-drawer-row .op-cancel": { padding: "5px 8px", fontSize: "11px" },
  "& .cp-drawer-status": { margin: "5px 8px", color: "var(--faint)", font: "400 12px/1.5 var(--sans)" },
  "& .cp-drawer-empty": { margin: "6px 8px 10px", color: "var(--faint)", font: "400 12px/1.5 var(--sans)" },
  "& .cp-drawer-connector": { padding: "7px 8px" },
  "& .cp-drawer-connector .cp-conn-name": { fontSize: "12.5px" },
  "& .cp-drawer-bottom": { padding: "10px 8px 0", borderTop: "1px solid var(--border-soft)" },
  "& .cp-drawer-bottom a": { color: "var(--muted)", font: "500 12px var(--sans)", textDecoration: "none" },
  "& .cp-drawer-bottom a:hover": { color: "var(--ink)" },
  "@media (max-width:640px)": {
    "& .cp-drawer-panel": { width: "min(320px,calc(100vw - 24px))" },
  },
})


export const Console = clientEntry(import.meta.url, function Console(handle: Handle) {
  let items: OpItem[] = []
  let loaded = false
  let hint = ""
  let hintIsError = false
  let mode: Mode = "chat"
  let chatDraft = ""
  let taskDraft = ""
  let messages: ChatMsg[] = []
  let chatBusy = false
  let busy = false
  let preview: PreviewData | undefined
  let previewPrompt = ""
  // Where the plan card is shown: right in the chat when the chat proposed the task, in the Cowork tab otherwise.
  let previewOrigin: "chat" | "task" = "task"
  let input: HTMLInputElement | undefined
  let codeInput: HTMLInputElement | undefined
  let listEl: HTMLElement | undefined
  let polling = false
  let pausedUntil = 0
  let isOpen = false
  let opening = false
  let panel: HTMLElement | undefined
  let returnTo: HTMLElement | null = null
  let discord: DiscordStatus = { connected: false, configured: true }
  let discordLoaded = false
  let discordFailed = false
  let schedules: ScheduleItem[] = []
  let automationsOpen = false
  const cancellingSchedules = new Set<string>()
  let runSessions: RunSession[] = []
  let sessionsState: "idle" | "loading" | "ready" | "error" = "idle"
  let selectedSessionId = ""
  let drawerOpen = false
  let drawerSearch = ""
  // The signed-in user's plan, captured from the session check when the Console opens. The local
  // template tier needs it for plan-aware replies; until it is known the server path answers instead.
  let userPlan: string | null = null
  let menuOpen = false
  let plusBtn: HTMLButtonElement | undefined
  let toolsOff = new Set<ToolId>()
  let menuView: "main" | "connectors" = "main"
  let connectors: { state: "idle" | "loading" | "ready" | "error"; enabled: boolean; canRequest: boolean; items: ConnectorItem[] } = {
    state: "idle",
    enabled: true,
    canRequest: false,
    items: [],
  }
  let connectorRequestPending = ""
  let connectorRequestMessage = ""
  let connectorRequestIsError = false
  const requestedConnectors = new Set<string>()
  let attachments: Attachment[] = []
  let uploading = 0
  let fileInput: HTMLInputElement | undefined
  let codeDraft = ""
  let codeError = ""
  let linking = false
  const cancelling = new Set<string>()
  const polledAt = new Map<string, number>()
  // One live stream per unfinished request (Server-Sent Events). If it cannot connect or drops, the request falls
  // back to polling and the stream is retried a few seconds later; nothing depends on it being up.
  const streams = new Map<string, EventSource>()
  const streamRetryAt = new Map<string, number>()
  const refresh = () => handle.update()
  const draft = () => (mode === "chat" ? chatDraft : taskDraft)
  // The task input and the code input replace each other, so a saved reference can be a removed node.
  const focusInput = () => {
    if (input?.isConnected) input.focus()
    else if (codeInput?.isConnected) codeInput.focus()
  }
  const say = (message = "", isError = false) => {
    hint = message
    hintIsError = isError
  }
  const setDraft = (value: string) => {
    if (mode === "chat") chatDraft = value
    else taskDraft = value
    if (input?.isConnected) input.value = value
  }
  const save = () =>
    store.save(
      STORE_KEY,
      items.map(({ approval: _approval, approvalPending: _pending, live: _live, stepsDone: _done, ...item }) => item),
      MAX_ITEMS,
    )
  const saveChat = () => store.save(CHAT_KEY, messages, MAX_CHAT_ITEMS)
  const patch = (id: string, change: Partial<OpItem>) => {
    items = items.map((item) => (item.id === id ? { ...item, ...change } : item))
  }
  const networkError = () => {
    if (!handle.signal.aborted) say("Network error. Please try again.", true)
  }
  const scrollDown = () =>
    handle.queueTask(() => {
      if (listEl) listEl.scrollTop = listEl.scrollHeight
    })
  const pushAssistant = (text: string, started = false) => {
    messages = [...messages, { role: "assistant" as const, text, started }].slice(-MAX_CHAT_ITEMS)
    saveChat()
  }

  const saveTools = () => {
    try {
      localStorage.setItem(TOOLS_KEY, JSON.stringify([...toolsOff]))
    } catch {}
  }
  const toggleTool = (id: ToolId) => {
    if (toolsOff.has(id)) toolsOff.delete(id)
    else toolsOff.add(id)
    saveTools()
    refresh()
  }
  const loadConnectors = async () => {
    if (connectors.state === "loading" || connectors.state === "ready") return
    connectors = { ...connectors, state: "loading" }
    refresh()
    try {
      const r = await api<{ enabled?: boolean; canRequest?: boolean; items?: ConnectorItem[] }>("/api/controller/connectors", { signal: handle.signal })
      connectors = r.ok
        ? { state: "ready", enabled: r.data.enabled !== false, canRequest: r.data.canRequest === true, items: r.data.items ?? [] }
        : { ...connectors, state: "error" }
    } catch {
      connectors = { ...connectors, state: "error" }
    }
    refresh()
  }
  const openConnectors = () => {
    menuView = "connectors"
    void loadConnectors()
    refresh()
  }
  const connectorRequestKey = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase()
  const requestConnector = async (value: string) => {
    const name = value.trim().replace(/\s+/g, " ")
    const key = connectorRequestKey(name)
    if (!connectors.canRequest || !name || connectorRequestPending || requestedConnectors.has(key)) return
    connectorRequestPending = key
    connectorRequestMessage = ""
    connectorRequestIsError = false
    refresh()
    try {
      const result = await api("/api/controller/connectors/request", {
        method: "POST",
        body: { name },
        signal: handle.signal,
      })
      if (!result.ok) {
        connectorRequestMessage = reason(result, "Could not send the connector request.")
        connectorRequestIsError = true
      } else {
        requestedConnectors.add(key)
        connectorRequestMessage = `Request sent for ${name}.`
      }
    } catch {
      connectorRequestMessage = "Network error. Please try again."
      connectorRequestIsError = true
    } finally {
      connectorRequestPending = ""
      refresh()
    }
  }

  const attachFiles = async (list: FileList | null) => {
    const picked = list ? [...list] : []
    if (fileInput) fileInput.value = ""
    if (!picked.length) return
    menuOpen = false
    const room = MAX_ATTACH - attachments.length - uploading
    if (room <= 0) {
      say(`You can attach up to ${MAX_ATTACH} files.`, true)
      return
    }
    const maxFileBytes = uploadLimitBytes(userPlan === "trial" ? "trial" : "free")
    for (const file of picked.slice(0, room)) {
      if (file.size > maxFileBytes) {
        say(`${file.name} is over ${fmtSize(maxFileBytes)}.`, true)
        continue
      }
      uploading++
      refresh()
      try {
        const form = new FormData()
        form.append("file", file)
        const r = await api<{ id?: string; name?: string; size?: number }>("/api/controller/uploads", {
          body: form,
          timeout: SLOW_API_MS,
          signal: handle.signal,
        })
        if (r.ok && r.data.id) attachments = [...attachments, { id: r.data.id, name: r.data.name || file.name, size: r.data.size ?? file.size }]
        else say(reason(r, `Could not attach ${file.name}.`), true)
      } catch {
        say(`Could not attach ${file.name}.`, true)
      }
      uploading--
    }
    refresh()
  }
  const removeAttachment = (id: string) => {
    attachments = attachments.filter((file) => file.id !== id)
    refresh()
    void api("/api/controller/uploads/delete", { method: "POST", body: { id }, signal: handle.signal }).catch(() => {})
  }

  const closeMenu = (restoreFocus = false) => {
    if (!menuOpen) return
    menuOpen = false
    menuView = "main"
    refresh()
    if (restoreFocus) plusBtn?.focus()
  }

  const setMode = (next: Mode) => {
    if (mode === next) return
    mode = next
    menuOpen = false
    try {
      localStorage.setItem(MODE_KEY, next)
    } catch {}
    say("")
    if (input?.isConnected) input.value = draft()
    refresh()
    if (next === "chat") scrollDown()
    setTimeout(focusInput, 30)
  }

  const loadDiscord = async () => {
    try {
      const r = await api<DiscordStatus>("/api/controller/discord", { signal: handle.signal })
      if (r.ok) {
        discord = { ...r.data, connected: Boolean(r.data.connected), configured: r.data.configured !== false }
        discordFailed = false
      } else {
        discordFailed = true
      }
    } catch {
      discordFailed = !handle.signal.aborted
    } finally {
      discordLoaded = true
      if (!handle.signal.aborted) refresh()
    }
  }

  const loadSchedules = async () => {
    try {
      const r = await api<{ schedules?: ScheduleItem[] }>("/api/controller/schedules", { signal: handle.signal })
      if (r.ok && r.data.schedules) schedules = r.data.schedules
    } catch {
      // Schedules are auxiliary; a failed load just leaves the last known list.
    } finally {
      if (!handle.signal.aborted) refresh()
    }
  }

  const loadRunSessions = async (force = false) => {
    if (sessionsState === "loading" || (!force && sessionsState === "ready")) return
    sessionsState = "loading"
    refresh()
    try {
      const r = await api<{ sessions?: RunSession[] }>("/api/controller/sessions", { signal: handle.signal })
      if (!r.ok) {
        sessionsState = "error"
      } else {
        runSessions = r.data.sessions ?? []
        sessionsState = "ready"
      }
    } catch {
      sessionsState = "error"
    } finally {
      if (!handle.signal.aborted) refresh()
    }
  }

  const openDrawer = () => {
    if (!drawerOpen) {
      drawerOpen = true
      refresh()
    }
    void loadConnectors()
    void loadSchedules()
    void loadRunSessions()
  }

  const closeDrawer = () => {
    if (!drawerOpen) return
    drawerOpen = false
    refresh()
  }

  const deleteSchedule = async (id: string) => {
    if (cancellingSchedules.has(id)) return
    cancellingSchedules.add(id)
    try {
      await api("/api/controller/schedules/delete", { method: "POST", body: { id }, signal: handle.signal })
      schedules = schedules.filter((s) => s.id !== id)
    } catch {
      networkError()
    } finally {
      cancellingSchedules.delete(id)
      refresh()
    }
  }

  // The Console is an overlay on whatever page the person is on. It stays mounted while closed,
  // so requests keep being tracked and the latest status is there when it opens again.
  const open = () => {
    if (isOpen || opening) return
    opening = true
    // The agent API needs an account. Send logged-out visitors to sign in first.
    fetch("/api/auth/get-session", { credentials: "same-origin", cache: "no-store" })
      .then((r) => (r.ok ? r.json() : undefined))
      .then((data) => {
        opening = false
        // Only a definitive "no session" response redirects; errors fall through
        // and the API's own 401 handling takes over.
        if (data === null) {
          window.location.assign("/login?next=" + encodeURIComponent(CONSOLE_PATH))
          return
        }
        isOpen = true
        const plan = (data as { user?: { plan?: unknown } } | undefined)?.user?.plan
        userPlan = typeof plan === "string" ? plan : null
        returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null
        document.documentElement.style.overflow = "hidden"
        refresh()
        scrollDown()
        loadDiscord()
        loadSchedules()
        setTimeout(focusInput, 30)
      })
      .catch(() => {
        opening = false
      })
  }

  const close = () => {
    if (!isOpen) return
    isOpen = false
    menuOpen = false
    document.documentElement.style.overflow = ""
    refresh()
    if (returnTo?.isConnected) returnTo.focus()
    returnTo = null
  }

  const startNewSession = () => {
    if (busy || chatBusy || uploading) return
    selectedSessionId = ""
    preview = undefined
    previewPrompt = ""
    taskDraft = ""
    drawerOpen = false
    setMode("task")
    setDraft("")
    if (!isOpen) open()
    else {
      refresh()
      setTimeout(focusInput, 30)
    }
  }

  const createAutomation = () => {
    if (busy || chatBusy || uploading) return
    selectedSessionId = ""
    preview = undefined
    previewPrompt = ""
    taskDraft = ""
    drawerOpen = false
    setMode("task")
    setDraft("")
    say('To schedule a task, start with “every day at 9am:” or “every Monday at 9am:”.')
    if (!isOpen) open()
    else {
      refresh()
      setTimeout(focusInput, 30)
    }
  }

  // Returns null on success, otherwise the text to show the person (an error or a clarifying question).
  const previewGoal = async (prompt: string, origin: "task" | "chat"): Promise<string | null> => {
    busy = true
    if (origin === "task") say("Preparing a preview…")
    refresh()
    let problem: string | null = null
    try {
      const r = await api<PreviewData>("/api/controller/agent/preview", {
        body: { prompt, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, off: [...toolsOff], files: attachments.map((file) => file.id) },
        timeout: SLOW_API_MS,
        signal: handle.signal,
      })
      if (!r.ok) {
        problem = reason(r, "Could not generate a preview.")
      } else if (r.data.scheduled) {
        const when = scheduleWhen(r.data.scheduled)
        if (origin === "chat") pushAssistant(`Scheduled — ${when}: "${r.data.scheduled.prompt}". You can cancel it in the Cowork tab.`)
        else say(`Scheduled — ${when}. See Scheduled below.`)
        setDraft("")
        void loadSchedules()
      } else if (origin === "chat" && (r.data.incomplete || !r.data.complete || !r.data.agent_plan)) {
        problem = r.data.question || "I need a bit more detail before I can queue that."
      } else {
        preview = r.data
        previewPrompt = prompt
        previewOrigin = origin
      }
      if (origin === "task" && !r.data.scheduled) say(problem && !r.ok ? problem : "", Boolean(problem && !r.ok))
    } catch {
      problem = "Network error. Please try again."
      if (origin === "task") networkError()
    } finally {
      busy = false
      if (!handle.signal.aborted) {
        refresh()
        if (origin === "task" && !preview) focusInput()
      }
    }
    return problem
  }

  const clearPreview = () => {
    preview = undefined
    previewPrompt = ""
    refresh()
    focusInput()
  }

  const editPreview = () => {
    const prompt = previewPrompt
    const question = preview?.question
    preview = undefined
    previewPrompt = ""
    setDraft(prompt)
    say(question || "Edit the request and try again.")
    refresh()
    focusInput()
  }

  const executePlan = async () => {
    if (!preview) return
    const data = preview
    const prompt = previewPrompt
    const fromChat = previewOrigin === "chat"
    if (data.incomplete || !data.complete || !data.agent_plan) {
      editPreview()
      return
    }

    preview = undefined
    previewPrompt = ""
    busy = true
    say("Starting the agent…")
    refresh()
    try {
      const r = await api<{ command_id?: string; status?: string }>("/api/controller/agent/execute", {
        body: { agent_plan: data.agent_plan },
        timeout: SLOW_API_MS,
        signal: handle.signal,
      })
      const id = r.data.command_id
      if (!r.ok || !id) {
        say(reason(r, "Could not start that request."), true)
        preview = data // keep the plan on screen so it can be retried
        previewPrompt = prompt
        return
      }
      items = [
        ...items,
        { id, prompt, ts: Date.now(), status: r.data.status || "processing", note: "" },
      ].slice(-MAX_ITEMS)
      selectedSessionId = id
      runSessions = [
        { id, prompt, status: r.data.status || "processing", kind: "agent", ts: items[items.length - 1]?.ts ?? Date.now() },
        ...runSessions.filter((session) => session.id !== id),
      ].slice(0, MAX_ITEMS)
      sessionsState = "ready"
      save()
      attachments = [] // the run now owns them
      const started = items.find((entry) => entry.id === id)
      if (started) watch(started)
      if (fromChat) pushAssistant("Started. Progress and approvals are in the Cowork tab.", true)
      else setDraft("")
      say(fromChat ? "" : "Request started.")
      if (fromChat) scrollDown()
    } catch {
      networkError()
      preview = data
      previewPrompt = prompt
    } finally {
      busy = false
      if (!handle.signal.aborted) {
        refresh()
        focusInput()
      }
    }
  }

  const sendChat = async (text: string) => {
    const history = messages.slice(-8).map(({ role, text: t }) => ({ role, text: t }))
    messages = [...messages, { role: "user" as const, text }].slice(-MAX_CHAT_ITEMS)
    saveChat()
    setDraft("")
    say("")
    chatBusy = true
    refresh()
    scrollDown()
    // A message that never got an answer goes back into the box, so it can be sent again without retyping.
    const unsend = () => {
      messages = messages.slice(0, -1)
      saveChat()
      chatDraft = text
      if (mode === "chat" && input?.isConnected) input.value = text
    }
    try {
      // Tier 1: the deterministic template layer, same one the server runs first — instant and free.
      // It needs the live Discord/plan context, so it only answers once both are known.
      if (discordLoaded && userPlan !== null) {
        const canned = chatReply(text, {
          discord: discord.connected ? `connected (${discord.guild?.name ?? "Discord server"})` : "not connected",
          plan: userPlan === "trial" ? "Trial" : userPlan === "free" ? "Free" : "none",
        })
        if (canned) {
          pushAssistant(canned)
          return
        }
      }
      const r = await api<{ reply?: string; task?: string | null }>("/api/controller/chat", {
        body: { message: text, history },
        timeout: SLOW_API_MS,
        signal: handle.signal,
      })
      if (!r.ok || !r.data.reply) {
        say(reason(r, "Could not get a reply."), true)
        unsend()
      } else if (r.data.task) {
        // The chat never runs anything itself: a task goes to the Cowork tab as a plan the person reviews and runs.
        if (preview) {
          pushAssistant("There's already a task waiting in the Cowork tab. Run or cancel it, then ask me again.")
        } else {
          const problem = await previewGoal(r.data.task, "chat")
          if (problem) pushAssistant(problem)
          else pushAssistant(r.data.reply) // the plan card appears right under this reply
        }
      } else {
        pushAssistant(r.data.reply)
      }
    } catch {
      networkError()
      if (!handle.signal.aborted) unsend()
    } finally {
      chatBusy = false
      if (!handle.signal.aborted) {
        refresh()
        scrollDown()
        focusInput()
      }
    }
  }

  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    const text = draft().trim()
    if (!text) return
    if (mode === "chat") {
      if (!chatBusy) sendChat(text)
    } else if (!busy && !preview) {
      void previewGoal(text, "task")
    }
  }

  const linkServer = async () => {
    if (linking) return
    const code = codeDraft.replace(/[^A-Za-z]/g, "").toUpperCase()
    if (code.length !== 6) {
      codeError = "Enter the 6-letter code from /link, like DGF-GFJ."
      refresh()
      return
    }
    linking = true
    codeError = ""
    refresh()
    try {
      const r = await api<{ connected?: boolean; guild?: { id: string; name: string } }>("/api/controller/discord/link", {
        body: { code },
        signal: handle.signal,
      })
      if (!r.ok) {
        codeError = reason(r, "Could not link that code.")
      } else {
        discord = { ...discord, connected: true, guild: r.data.guild ?? null }
        codeDraft = ""
        say("")
      }
    } catch {
      codeError = "Network error. Please try again."
    } finally {
      linking = false
      if (!handle.signal.aborted) {
        refresh()
        if (discord.connected) setTimeout(focusInput, 30)
      }
    }
  }

  const unlinkServer = async () => {
    if (!window.confirm("Disconnect this server? Your Cowork runs will lose access to it until you link it again.")) return
    try {
      const r = await api("/api/controller/discord/unlink", { method: "POST", body: {}, signal: handle.signal })
      if (!r.ok) {
        say(reason(r, "Could not disconnect."), true)
      } else {
        discord = { ...discord, connected: false, guild: null }
        say("")
      }
    } catch {
      networkError()
    }
    refresh()
  }

  const approveOp = async (item: OpItem, approved: boolean) => {
    if (!item.approval || item.approvalPending) return
    patch(item.id, { approvalPending: true })
    refresh()
    try {
      const r = await api("/api/controller/agent/approve/" + encodeURIComponent(item.id), {
        method: "POST",
        body: { approval_token: item.approval.approval_token, approved },
        signal: handle.signal,
      })
      if (!r.ok) {
        say(reason(r, "Could not submit that decision."), true)
        patch(item.id, { approvalPending: false })
      } else {
        patch(item.id, { status: "processing", approval: undefined, approvalPending: false })
        say("")
      }
      save()
    } catch {
      networkError()
      patch(item.id, { approvalPending: false })
    }
    refresh()
  }

  const cancelOp = async (item: OpItem) => {
    cancelling.add(item.id)
    refresh()
    try {
      const r = await api("/api/controller/agent/cancel/" + encodeURIComponent(item.id), { method: "POST", signal: handle.signal })
      if (r.ok) {
        patch(item.id, { status: "cancelled", note: "" })
        save()
      } else {
        say(reason(r, "Could not cancel."), true)
      }
    } catch {
      networkError()
    }
    cancelling.delete(item.id)
    refresh()
  }

  const closeStream = (id: string) => {
    streams.get(id)?.close()
    streams.delete(id)
  }

  // Opens the live stream for a request that has not finished. Safe to call repeatedly.
  const watch = (item: OpItem) => {
    if (typeof EventSource === "undefined" || FINAL.has(item.status) || streams.has(item.id)) return
    if (Date.now() < (streamRetryAt.get(item.id) ?? 0)) return
    const id = item.id
    const source = new EventSource("/api/controller/agent/stream/" + encodeURIComponent(id))
    streams.set(id, source)

    const change = (next: Partial<OpItem>) => {
      patch(id, next)
      if (!handle.signal.aborted) refresh()
    }
    const parse = (event: Event) => {
      try {
        return JSON.parse((event as MessageEvent<string>).data) as Record<string, unknown>
      } catch {
        return {}
      }
    }
    const text = (value: unknown, max = 120) => (typeof value === "string" ? value.slice(0, max) : "")

    source.addEventListener("snapshot", (event) => {
      const data = parse(event)
      const approval = data.approval as { approval_token?: string; label?: string; tool?: string } | undefined
      change({
        ...(typeof data.status === "string" && !FINAL.has(data.status) ? { status: data.status } : {}),
        ...(approval?.approval_token ? { approval: { approval_token: approval.approval_token, label: approval.label, tool: approval.tool } } : {}),
        stepsDone: typeof data.steps_done === "number" ? data.steps_done : 0,
      })
    })
    source.addEventListener("thinking", () => change({ live: "Thinking…" }))
    source.addEventListener("step_start", (event) => {
      const data = parse(event)
      change({ live: text(data.label) || "Working…" })
      if (typeof data.index === "number") {
        const tool = text(data.tool, 60)
        const prevSteps = items.find((entry) => entry.id === id)?.runSteps
        // A rejected/timed-out approval never gets a step_end — the next real step_start retires its "waiting" row.
        const settled = (prevSteps ?? []).map((s) =>
          s.state === "waiting" && s.index !== data.index ? { ...s, state: "failed" as const } : s,
        )
        patch(id, {
          runSteps: mergeRunStep(settled, {
            tool,
            label: text(data.label, 160),
            index: data.index,
            state: "active",
            at: Date.now(),
          }),
        })
      }
    })
    source.addEventListener("step_end", (event) => {
      const data = parse(event)
      const done = (items.find((entry) => entry.id === id)?.stepsDone ?? 0) + 1
      change({ stepsDone: done, live: data.ok === false ? `Step failed: ${text(data.error, 80) || text(data.label)}` : "" })
      if (typeof data.index === "number") {
        const prev = items.find((entry) => entry.id === id)?.runSteps?.find((s) => s.index === data.index)
        patch(id, {
          runSteps: mergeRunStep(items.find((entry) => entry.id === id)?.runSteps, {
            tool: text(data.tool, 60) || prev?.tool || "",
            label: text(data.label, 160) || prev?.label || "",
            index: data.index,
            state: data.ok === false ? "failed" : "done",
            ms: prev?.at ? Date.now() - prev.at : undefined,
          }),
        })
      }
    })
    source.addEventListener("approval", (event) => {
      const data = parse(event)
      if (typeof data.approval_token !== "string") return
      const prev = items.find((entry) => entry.id === id)
      const nextIndex = (prev?.runSteps ?? []).reduce((m, s) => Math.max(m, s.index), -1) + 1
      patch(id, {
        runSteps: mergeRunStep(prev?.runSteps, {
          tool: text(data.tool, 60),
          label: text(data.label, 160),
          index: nextIndex,
          state: "waiting",
        }),
      })
      change({
        status: "awaiting_approval",
        live: "",
        approval: { approval_token: data.approval_token, label: text(data.label, 600), tool: text(data.tool, 60) },
        approvalPending: false,
      })
    })
    source.addEventListener("resumed", () => change({ status: "processing", approval: undefined, approvalPending: false }))
    source.addEventListener("done", () => {
      // The final text lives behind the status endpoint; ask for it right away instead of waiting for the next tick.
      closeStream(id)
      change({ live: "" })
      polledAt.set(id, 0)
      void poll()
    })
    source.onerror = () => {
      // The browser would retry on its own, but a stream that keeps failing should hand over to polling cleanly.
      closeStream(id)
      streamRetryAt.set(id, Date.now() + STREAM_RETRY_MS)
    }
  }

  const poll = async () => {
    if (polling || Date.now() < pausedUntil) return
    polling = true
    const now = Date.now()
    const due = items.filter(
      (item) =>
        (!FINAL.has(item.status) || item.outputs === undefined) &&
        now - (polledAt.get(item.id) ?? 0) >= (streams.has(item.id) ? STREAM_SAFETY_POLL_MS : pollDelay(item, now)),
    )
    try {
      await Promise.all(
        due.map(async (item) => {
          polledAt.set(item.id, now)
          if (!FINAL.has(item.status) && now - item.ts > GIVE_UP_MS) return patch(item.id, { status: "stalled" })
          try {
            const r = await api<{
              status?: string
              error?: string
              result?: string
              outputs?: RunOutput[]
              approval?: { approval_token?: string; label?: string; tool?: string }
            }>("/api/controller/agent/status/" + encodeURIComponent(item.id), { signal: handle.signal })
            if (r.status === 401) {
              pausedUntil = Date.now() + SESSION_RETRY_MS
              return say(reason(r, ""), true)
            }
            if (r.status === 404) return patch(item.id, { status: "unknown", note: "" })
            if (!r.ok || !r.data.status) return
            const note = r.data.error || r.data.result || ""
            const outputs = Array.isArray(r.data.outputs) ? r.data.outputs : []
            const outputsChanged = item.outputs === undefined || JSON.stringify(outputs) !== JSON.stringify(item.outputs)
            const approval =
              r.data.status === "awaiting_approval" && typeof r.data.approval?.approval_token === "string"
                ? {
                    approval_token: r.data.approval.approval_token,
                    label: r.data.approval.label,
                    tool: r.data.approval.tool,
                  }
                : undefined
            if (
              r.data.status !== item.status ||
              note !== item.note ||
              outputsChanged ||
              approval?.approval_token !== item.approval?.approval_token
            ) {
              patch(item.id, {
                status: r.data.status,
                note,
                outputs,
                approval,
                approvalPending: false,
                ...(FINAL.has(r.data.status) ? { live: "" } : {}),
              })
              if (FINAL.has(r.data.status)) closeStream(item.id)
            }
          } catch {}
        }),
      )
    } finally {
      polling = false
    }
    if (due.length && !handle.signal.aborted) {
      save()
      refresh()
    }
  }

  const scrollToSession = (id: string, attempt = 0) => {
    const row = document.getElementById("run-session-" + id)
    if (row) {
      row.scrollIntoView({ block: "nearest" })
      return
    }
    if (attempt < 20 && !handle.signal.aborted) setTimeout(() => scrollToSession(id, attempt + 1), 50)
  }

  const openRunSession = (session: RunSession) => {
    if (busy) return
    const existing = items.find((item) => item.id === session.id)
    const item = existing
      ? { ...existing, prompt: session.prompt, ts: session.ts, status: session.status }
      : {
          id: session.id,
          prompt: session.prompt,
          ts: session.ts,
          status: session.status,
          note: "",
        }
    items = [...items.filter((entry) => entry.id !== session.id), item].sort((a, b) => a.ts - b.ts).slice(-MAX_ITEMS)
    selectedSessionId = session.id
    preview = undefined
    previewPrompt = ""
    drawerOpen = false
    setMode("task")
    save()
    refresh()
    if (!isOpen) open()
    setTimeout(() => scrollToSession(session.id), 40)
    watch(item)
    void poll()
  }

  handle.queueTask(() => {
    items = store.load<OpItem>(STORE_KEY).filter((item) => item && typeof item.id === "string" && typeof item.prompt === "string")
    messages = store
      .load<ChatMsg>(CHAT_KEY)
      .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.text === "string")
      .map((m) => ({ role: m.role, text: m.text }))
    try {
      if (localStorage.getItem(MODE_KEY) === "task") mode = "task"
      const saved = JSON.parse(localStorage.getItem(TOOLS_KEY) || "[]")
      if (Array.isArray(saved)) toolsOff = new Set(saved.filter((id): id is ToolId => typeof id === "string" && TOOL_IDS.has(id)))
    } catch {}
    loaded = true
    refresh()

    const tick = setInterval(() => {
      if (document.hidden) return
      for (const item of items) watch(item)
      poll()
    }, POLL_MS)
    handle.signal.addEventListener("abort", () => {
      clearInterval(tick)
      for (const id of [...streams.keys()]) closeStream(id)
      document.documentElement.style.overflow = ""
    })

    // Every "Open Console" link opens the overlay. Capture phase, so it wins over any link handling.
    document.addEventListener(
      "click",
      (event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        if (!(event.target instanceof Element) || !event.target.closest("[data-open-console]")) return
        event.preventDefault()
        event.stopImmediatePropagation()
        open()
      },
      { capture: true, signal: handle.signal },
    )

    document.addEventListener(
      "keydown",
      (event) => {
        if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
          event.preventDefault()
          if (isOpen) close()
          else open()
          return
        }
        if (event.key === "Escape") {
          if (drawerOpen) closeDrawer()
          else if (isOpen && menuOpen) closeMenu(true)
          else if (isOpen) close()
          return
        }
        if (event.key === "Tab" && isOpen && panel) {
          const nodes = [...panel.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), [href]")]
          const first = nodes[0]
          const last = nodes[nodes.length - 1]
          if (!first || !last) return
          const active = document.activeElement
          if (!panel.contains(active) || (event.shiftKey && active === first)) {
            event.preventDefault()
            ;(event.shiftKey ? last : first).focus()
          } else if (!event.shiftKey && active === last) {
            event.preventDefault()
            first.focus()
          }
        }
      },
      { signal: handle.signal },
    )

    poll()

    // Arriving at the Console's address (after signing in or finishing the walkthrough) opens it right away.
    if (new URLSearchParams(window.location.search).has("console")) open()
  })

  const stepClass = (s: RunStep) => (s.state === "done" ? "done" : s.state === "failed" ? "fail" : "wait")
  const stepTime = (s: RunStep) =>
    s.ms !== undefined ? `${(s.ms / 1000).toFixed(s.ms < 10000 ? 1 : 0)}s` : s.state === "active" ? "running" : "paused"

  const rows = () =>
    [...items].reverse().map((item) => {
      const live = !FINAL.has(item.status)
      const inlineApproval = live && item.status === "awaiting_approval" && !!item.runSteps?.some((s) => s.state === "waiting")
      return (
      <article
        key={item.id}
        id={"run-session-" + item.id}
        aria-current={selectedSessionId === item.id ? "true" : undefined}
        class={(FINAL.has(item.status) ? "cp-row" : "cp-row is-live") + (selectedSessionId === item.id ? " selected" : "")}
      >
        <div>
          {live ? (
            <div class="run-trace cp-trace">
              <div class="rt-head">
                <code class="rt-id">{item.id.slice(0, 8)}</code>
                <span class="rt-goal" title={item.prompt}>{item.prompt}</span>
                <span class="rt-state">
                  <i />
                  {LABELS[item.status] || item.status}
                </span>
              </div>
              <ol class="rt-steps">
                {(item.runSteps ?? []).map((s) => (
                  <li key={s.index} class={stepClass(s)}>
                    <i />
                    <code>{s.tool || "…"}</code>
                    <span>{s.label || s.tool}</span>
                    {s.state === "waiting" && item.approval ? (
                      <div class="rt-actions">
                        <u class={item.approvalPending ? "off" : ""} mix={on("click", () => approveOp(item, false))}>Reject</u>
                        <b class={item.approvalPending ? "off" : ""} mix={on("click", () => approveOp(item, true))}>Approve</b>
                      </div>
                    ) : (
                      <em>{stepTime(s)}</em>
                    )}
                  </li>
                ))}
                {item.live === "Thinking…" ? (
                  <li class="wait">
                    <i />
                    <code>thinking</code>
                    <span>choosing the next step</span>
                    <em>…</em>
                  </li>
                ) : null}
                {!item.runSteps?.length ? (
                  <li class="wait">
                    <i />
                    <code>queued</code>
                    <span>waiting for the first step</span>
                    <em>…</em>
                  </li>
                ) : null}
              </ol>
              <div class="rt-log">
                <span>›</span>
                {item.live || (item.status === "awaiting_approval" ? "paused — waiting for your approval" : "working…")} ·{" "}
                {item.stepsDone ?? 0} of 12 done
                <s />
              </div>
              <div class="rt-track" role="progressbar" aria-label="Steps finished" aria-valuemin={0} aria-valuemax={12} aria-valuenow={item.stepsDone ?? 0}>
                {Array.from({ length: 12 }, (_, i) => (
                  <b key={i} class={i < (item.stepsDone ?? 0) ? "on" : i === (item.stepsDone ?? 0) && item.status !== "awaiting_approval" ? "now" : i === (item.stepsDone ?? 0) ? "wait" : ""} />
                ))}
              </div>
            </div>
          ) : (
            <>
              <div class="cp-prompt">{item.prompt}</div>
              <div class="cp-meta">
                <time class="op-time" datetime={new Date(item.ts).toISOString()}>
                  {stamp(item.ts)}
                </time>
              </div>
            </>
          )}
          {item.note ? <div class="cp-note">{item.note}</div> : null}
          {item.outputs?.length ? (
            <div class="cp-output-files" aria-label="Downloadable files">
              {item.outputs.map((file) => (
                <a
                  class="cp-output-file"
                  href={`/api/controller/agent/output/${encodeURIComponent(item.id)}/${encodeURIComponent(file.id)}`}
                  download={file.name}
                >
                  {file.name} <span>{fmtSize(file.size)}</span>
                </a>
              ))}
            </div>
          ) : null}
        </div>
        <div class="cp-side">
          <span class={"badge s-" + (item.status === "running" ? "processing" : item.status)}>
            <i />
            {LABELS[item.status] || item.status}
          </span>
          {item.status === "processing" || item.status === "awaiting_approval" ? (
            <button
              class="op-cancel"
              type="button"
              disabled={cancelling.has(item.id)}
              title="Cancel this request. Steps that already ran are not undone."
              mix={on("click", () => cancelOp(item))}
            >
              Cancel
            </button>
          ) : null}
          {item.status === "awaiting_approval" && item.approval && !inlineApproval ? (
            <>
              <span class="cp-approval-label">
                {item.approval.label || item.approval.tool || "An action needs your approval"}
              </span>
              <button
                class="op-cancel"
                type="button"
                disabled={item.approvalPending}
                mix={on("click", () => approveOp(item, false))}
              >
                Reject
              </button>
              <button
                class="op-cancel op-approve"
                type="button"
                disabled={item.approvalPending}
                mix={on("click", () => approveOp(item, true))}
              >
                Approve
              </button>
            </>
          ) : null}
        </div>
      </article>
      )
    })

  const previewView = (data: PreviewData) => {
    const incomplete = data.incomplete || !data.complete || !data.agent_plan
    return (
      <div class="cp-preview">
        <h3 class="cp-label">Summary</h3>
        {incomplete ? <p class="cp-preview-question">{data.question || "Can you clarify your request?"}</p> : null}
        {data.summary ? <p class="cp-preview-summary">{data.summary}</p> : null}
        <div class="cp-preview-actions">
          <button class="cp-preview-btn" type="button" mix={on("click", clearPreview)}>
            Cancel
          </button>
          {incomplete ? (
            <button class="cp-preview-btn cp-preview-run" type="button" mix={on("click", editPreview)}>
              Edit request
            </button>
          ) : (
            <>
              <button class="cp-preview-btn" type="button" mix={on("click", editPreview)}>
                Edit request
              </button>
              <button class="cp-preview-btn cp-preview-run" type="button" disabled={busy} mix={on("click", executePlan)}>
                Run
              </button>
            </>
          )}
        </div>
      </div>
    )
  }

  // Starting points for an empty list. Picking one only fills the box; nothing is sent until the person sends it.
  const emptyView = (title: string, ideas: string[]) => (
    <div class="cp-empty">
      <p class="cp-empty-title">{title}</p>
      <div class="cp-ideas">
        {ideas.map((idea) => (
          <button
            key={idea}
            class="cp-idea"
            type="button"
            mix={on("click", () => {
              setDraft(idea)
              refresh()
              focusInput()
            })}
          >
            {idea}
          </button>
        ))}
      </div>
    </div>
  )

  const chatView = () =>
    messages.length || chatBusy || (preview && previewOrigin === "chat") ? (
      <div class="cp-chat">
        {messages.map((m, index) => (
          <div key={index} class={m.role === "user" ? "cp-msg user" : "cp-msg bot"}>
            {m.text}
            {m.started ? (
              <div>
                <span class="cp-started">
                  Cowork started
                  <button type="button" mix={on("click", () => setMode("task"))}>
                    View
                  </button>
                </span>
              </div>
            ) : null}
          </div>
        ))}
        {preview && previewOrigin === "chat" ? previewView(preview) : null}
        {chatBusy ? <div class="cp-msg bot typing">…</div> : null}
      </div>
    ) : (
      emptyView("What should we do in your server?", [
        "What can you do?",
        "List the channels in my server",
        "Create a text channel called news",
      ])
    )

  const connectView = () => (
    <div class="cp-connect">
      <h3>Discord is optional</h3>
      <p>Use Web Search, Code, and file uploads without connecting a server. Link Discord only for Discord tasks.</p>
      {discord.configured ? (
        <>
          <p>
            To connect, run <code>/link</code> in your server and enter the code the bot gives you.
          </p>
          <form
            class="cp-code-form"
            autoComplete="off"
            mix={on("submit", (event) => {
              event.preventDefault()
              linkServer()
            })}
          >
            <input
              class="cp-code"
              type="text"
              placeholder="ABC-DEF"
              maxLength={7}
              aria-label="Link code"
              disabled={linking}
              mix={[
                on("input", (event) => {
                  const letters = event.currentTarget.value.replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 6)
                  const formatted = letters.length > 3 ? letters.slice(0, 3) + "-" + letters.slice(3) : letters
                  event.currentTarget.value = formatted
                  codeDraft = formatted
                  if (codeError) {
                    codeError = ""
                    refresh()
                  }
                }),
                ref((node) => {
                  codeInput = node
                  node.spellcheck = false
                }),
              ]}
            />
            <button class="cp-code-go" type="submit" disabled={linking}>
              {linking ? "Connecting…" : "Connect"}
            </button>
          </form>
          {codeError ? (
            <p class="cp-code-err" role="alert">
              {codeError}
            </p>
          ) : null}
          {discord.invite_url ? (
            <p class="cp-sub">
              Bot not in your server yet?{" "}
              <a href={discord.invite_url} target="_blank" rel="noopener noreferrer">
                Add it
              </a>
            </p>
          ) : null}
        </>
      ) : (
        <p>Server linking isn't set up on this deployment yet.</p>
      )}
    </div>
  )

  const taskView = () => {
    if (preview) return previewView(preview)
    if (!discordLoaded) return <p class="cp-empty">Loading…</p>
    if (discordFailed) {
      return (
        <div class="cp-connect">
          <h3>Couldn't load your server</h3>
          <p>Check your connection and try again.</p>
          <form class="cp-code-form" mix={on("submit", (event) => { event.preventDefault(); discordFailed = false; discordLoaded = false; refresh(); loadDiscord() })}>
            <button class="cp-code-go" type="submit" style={{ padding: "11px 18px" }}>Retry</button>
          </form>
        </div>
      )
    }
    return (
      <>
        {discord.connected ? (
          <div class="cp-server">
            <i class="cp-dot" aria-hidden="true" />
            <span>Connected to</span>
            <b>{discord.guild?.name || "your server"}</b>
            <button type="button" mix={on("click", unlinkServer)}>
              Disconnect
            </button>
          </div>
        ) : (
          connectView()
        )}
        {schedules.length > 0 ? (
          <>
            <p class="cp-label">Scheduled</p>
            {schedules.map((s) => (
              <div class="cp-row" key={s.id}>
                <div>
                  <p class="cp-prompt">{s.prompt}</p>
                  <div class="cp-meta">
                    <span class="op-time">{scheduleWhen(s)}</span>
                    <span class="op-time">· next {new Date(s.next_run_at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
                  </div>
                </div>
                <div class="cp-side">
                  <button
                    class="op-cancel"
                    type="button"
                    disabled={cancellingSchedules.has(s.id)}
                    mix={on("click", () => deleteSchedule(s.id))}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ))}
          </>
        ) : null}
        {loaded && items.length > 0 ? (
          <>
            <p class="cp-label">Recent</p>
            {rows()}
          </>
        ) : (
          // Before a server is linked there is nothing a suggestion could act on.
          discord.connected ? (
            emptyView("No Cowork yet. Try one of these.", ["List the channels in my server", "Create a text channel called news"])
          ) : (
            <p class="cp-empty">No Cowork yet.</p>
          )
        )}
      </>
    )
  }

  const connectorRow = (item: ConnectorItem, inDrawer = false) => {
    const requestKey = connectorRequestKey(item.name)
    return (
      <div key={item.slug} class={inDrawer ? "cp-conn cp-drawer-connector" : "cp-conn"}>
        <span class="cp-conn-ic" aria-hidden="true">{item.name.slice(0, 1)}</span>
        <span class="cp-conn-name">{item.name}</span>
        {item.connected ? (
          <span class="cp-conn-on">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M5 12.5l4.5 4.5L19 7.5" />
            </svg>
            Connected
          </span>
        ) : !item.available ? (
          connectors.canRequest ? (
            <button
              class="cp-conn-btn"
              type="button"
              disabled={Boolean(connectorRequestPending) || requestedConnectors.has(requestKey)}
              aria-label={"Request connector: " + item.name}
              mix={on("click", () => void requestConnector(item.name))}
            >
              {requestedConnectors.has(requestKey) ? "Requested" : connectorRequestPending === requestKey ? "Sending…" : "Request"}
            </button>
          ) : (
            <span class="cp-conn-lock">Trial</span>
          )
        ) : item.noAuth ? (
          <span class="cp-conn-lock">No sign-in</span>
        ) : (
          <a
            class="cp-conn-btn"
            href={"/settings/apps/connect?app=" + encodeURIComponent(item.slug)}
            mix={on("click", closeDrawer)}
          >
            Connect
          </a>
        )}
      </div>
    )
  }

  const connectorDirectory = (inDrawer = false) => {
    const query = connectorRequestKey(drawerSearch)
    const matches = connectors.items.filter((item) => !query || item.name.toLowerCase().includes(query) || item.slug.includes(query))
    const common = matches.filter((item) => item.common)
    const more = matches.filter((item) => !item.common)
    return (
      <>
        {connectors.state === "loading" && !connectors.items.length ? <p class={inDrawer ? "cp-drawer-status" : "cp-menu-note"}>Loading connectors…</p> : null}
        {connectors.state === "error" ? <p class={inDrawer ? "cp-drawer-status" : "cp-menu-note"}>Could not load connectors. Try again in a moment.</p> : null}
        {connectors.state === "ready" && !connectors.enabled ? <p class={inDrawer ? "cp-drawer-status" : "cp-menu-note"}>Connectors are not available right now.</p> : null}
        {connectors.enabled ? (
          <>
            {common.length ? (
              <>
                <p class={inDrawer ? "cp-drawer-group" : "cp-conn-group"}>Common</p>
                {common.map((item) => connectorRow(item, inDrawer))}
              </>
            ) : null}
            {more.length ? (
              <>
                <p class={inDrawer ? "cp-drawer-group" : "cp-conn-group"}>More connectors</p>
                {more.map((item) => connectorRow(item, inDrawer))}
              </>
            ) : null}
            {!matches.length && connectors.state === "ready" ? (
              <>
                <p class={inDrawer ? "cp-drawer-empty" : "cp-conn-empty"}>{query ? "No matching connectors." : "No connectors available."}</p>
                {connectors.canRequest && query.length <= 80 ? (
                  <button
                    class="cp-conn-btn"
                    type="button"
                    disabled={Boolean(connectorRequestPending) || requestedConnectors.has(query)}
                    mix={on("click", () => void requestConnector(drawerSearch))}
                  >
                    {requestedConnectors.has(query) ? "Requested" : connectorRequestPending === query ? "Sending…" : `Request “${drawerSearch.trim()}”`}
                  </button>
                ) : null}
                {connectors.canRequest && query.length > 80 ? (
                  <p class={inDrawer ? "cp-drawer-empty" : "cp-conn-empty"}>Connector names must be 80 characters or fewer.</p>
                ) : null}
              </>
            ) : null}
            {connectorRequestMessage ? (
              <p class={inDrawer ? "cp-drawer-status" : "cp-menu-note"} role={connectorRequestIsError ? "alert" : "status"}>
                {connectorRequestMessage}
              </p>
            ) : null}
          </>
        ) : null}
      </>
    )
  }

  return () => {
    const needsAttention = items.some((item) => item.status === "awaiting_approval")
    const showInput = mode === "chat" || discordLoaded
    const inputDisabled = mode === "chat" ? chatBusy : busy || Boolean(preview)
    const value = draft().trim()
    const trial = userPlan === "trial"
    const canAttach = trial || userPlan === "free"
    const tools = TOOL_ITEMS.filter((t) => trial || !t.trialOnly)
    const search = drawerSearch.trim().toLowerCase()
    const visibleSessions = runSessions.filter((session) => !search || session.prompt.toLowerCase().includes(search))
    return (
      <>
        <aside
          class={drawerOpen ? "cp-drawer-shell open" : "cp-drawer-shell"}
          aria-label="Workspace drawer"
          mix={[
            drawerStyle,
            on("mouseenter", openDrawer),
            on("mouseleave", closeDrawer),
            on("focusout", (event) => {
              const next = event.relatedTarget
              if (!(next instanceof Node) || !event.currentTarget.contains(next)) closeDrawer()
            }),
          ]}
        >
          <button
            class="cp-drawer-edge"
            type="button"
            aria-label="Open workspace menu"
            aria-expanded={drawerOpen ? "true" : "false"}
            title="Workspace"
            mix={[
              on("mouseenter", openDrawer),
              on("focus", openDrawer),
              on("click", openDrawer),
            ]}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M9 5l7 7-7 7" />
            </svg>
          </button>
          <nav class="cp-drawer-panel" aria-label="Workspace" aria-hidden={!drawerOpen ? "true" : undefined}>
            <div class="cp-drawer-head">
              <p class="cp-drawer-title">Workspace</p>
              <button class="cp-drawer-close" type="button" aria-label="Close workspace menu" mix={on("click", closeDrawer)}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
            <div class="cp-drawer-content">
              <button class="cp-drawer-new" type="button" disabled={busy || chatBusy || uploading > 0} mix={on("click", startNewSession)}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
                New session
              </button>
              <p class="cp-drawer-note">Each Cowork run is saved as its own session. Start a new one for a fresh task; earlier runs stay below.</p>
              <input
                class="cp-drawer-search"
                type="search"
                placeholder="Search connectors and sessions"
                aria-label="Search connectors and sessions"
                value={drawerSearch}
                mix={on("input", (event) => {
                  drawerSearch = event.currentTarget.value
                  refresh()
                })}
              />

              <section class="cp-drawer-section" aria-label="Automations">
                <button
                  class="cp-drawer-section-head"
                  type="button"
                  aria-expanded={automationsOpen ? "true" : "false"}
                  mix={on("click", () => {
                    automationsOpen = !automationsOpen
                    if (automationsOpen) void loadSchedules()
                    refresh()
                  })}
                >
                  <span>Automations</span>
                  <span class="cp-drawer-count">{schedules.length}</span>
                </button>
                {automationsOpen ? (
                  <>
                    {!schedules.length ? <p class="cp-drawer-empty">No scheduled automations yet.</p> : null}
                    {schedules.map((schedule) => (
                      <div class="cp-drawer-row" key={schedule.id}>
                        <span class="cp-drawer-row-label" title={schedule.prompt}>
                          {schedule.prompt}
                          <small class="cp-drawer-row-meta">{scheduleWhen(schedule)} · next {new Date(schedule.next_run_at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</small>
                        </span>
                        <button
                          class="op-cancel"
                          type="button"
                          disabled={cancellingSchedules.has(schedule.id)}
                          aria-label={"Cancel automation: " + schedule.prompt}
                          mix={on("click", () => deleteSchedule(schedule.id))}
                        >
                          Cancel
                        </button>
                      </div>
                    ))}
                    <button class="cp-drawer-row" type="button" disabled={busy || chatBusy || uploading > 0} mix={on("click", createAutomation)}>
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
                        <path d="M12 5v14M5 12h14" />
                      </svg>
                      <span class="cp-drawer-row-label">Schedule a task in Cowork</span>
                    </button>
                  </>
                ) : null}
              </section>

              <section class="cp-drawer-section" aria-label="Connectors">
                <p class="cp-drawer-section-head">Connectors</p>
                {connectorDirectory(true)}
              </section>

              <section class="cp-drawer-section" aria-label="Sessions">
                <p class="cp-drawer-section-head">Sessions <span class="cp-drawer-count">{runSessions.length}</span></p>
                {sessionsState === "loading" ? <p class="cp-drawer-status">Loading sessions…</p> : null}
                {sessionsState === "error" ? <p class="cp-drawer-status">Could not load sessions. Reopen the drawer to retry.</p> : null}
                {sessionsState === "ready" && !visibleSessions.length ? (
                  <p class="cp-drawer-empty">{search ? "No matching sessions." : "Your Cowork runs will appear here."}</p>
                ) : null}
                {visibleSessions.map((session) => (
                  <button
                    key={session.id}
                    class={selectedSessionId === session.id ? "cp-drawer-row selected" : "cp-drawer-row"}
                    type="button"
                    title={session.prompt}
                    disabled={busy}
                    aria-current={selectedSessionId === session.id ? "true" : undefined}
                    mix={on("click", () => openRunSession(session))}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M4 5h16v14H4zM8 9h8M8 13h5" />
                    </svg>
                    <span class="cp-drawer-row-label">{session.prompt}</span>
                    <span class="cp-drawer-row-meta">{stamp(session.ts)}</span>
                  </button>
                ))}
              </section>
              <div class="cp-drawer-bottom">
                <a href="/settings?apps=1" mix={on("click", closeDrawer)}>Manage connectors</a>
              </div>
            </div>
          </nav>
        </aside>
        <div
          class={isOpen ? "cp open" : "cp"}
          aria-hidden={isOpen ? undefined : "true"}
          mix={[
            paletteStyle,
            on("click", (event) => {
              if (event.target === event.currentTarget) close()
            }),
          ]}
        >
          <div
            class="cp-panel"
            role="dialog"
            aria-modal="true"
            aria-label="Console"
            mix={[
              ref((node) => {
                panel = node
              }),
              on("click", (event) => {
                if (menuOpen && event.target instanceof Element && !event.target.closest(".cp-plus-wrap")) closeMenu()
              }),
            ]}
          >
            <div class="cp-top">
              <div class="cp-tabs" role="tablist" aria-label="Console mode">
                <button
                  class="cp-tab"
                  type="button"
                  role="tab"
                  aria-selected={mode === "chat" ? "true" : "false"}
                  mix={on("click", () => setMode("chat"))}
                >
                  Ask
                </button>
                <button
                  class="cp-tab"
                  type="button"
                  role="tab"
                  aria-selected={mode === "task" ? "true" : "false"}
                  mix={on("click", () => setMode("task"))}
                >
                  Cowork
                  {needsAttention && mode !== "task" ? <i class="cp-dot" aria-label="Needs attention" /> : null}
                </button>
              </div>
              <div class="cp-keys">
                <a class="cp-esc" href="/settings" mix={on("click", close)}>
                  Settings
                </a>
                <button class="cp-esc" type="button" aria-label="Close console" title="Close (Esc)" mix={on("click", close)}>
                  Esc
                </button>
              </div>
            </div>
            {showInput ? (
              <form
                class={value ? "cp-head ready" : "cp-head"}
                autoComplete="off"
                mix={on("submit", (event) => submit(event))}
              >
                <div class="cp-plus-wrap">
                  <button
                    class="cp-plus"
                    type="button"
                    aria-label="Tools and connectors"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen ? "true" : "false"}
                    mix={[
                      ref((node) => {
                        plusBtn = node
                      }),
                      on("click", () => {
                        menuOpen = !menuOpen
                        menuView = "main"
                        // Reloaded each time the menu opens so a connection made meanwhile shows as connected.
                        if (menuOpen && connectors.state !== "loading") connectors = { ...connectors, state: "idle" }
                        refresh()
                      }),
                    ]}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M12 5v14M5 12h14" />
                    </svg>
                  </button>
                  {menuOpen ? (
                    <div class={menuView === "connectors" ? "cp-menu wide" : "cp-menu"} role="menu" aria-label="Tools and connectors">
                      {menuView === "connectors" ? (
                        <>
                          <button class="cp-item cp-back" type="button" mix={on("click", () => { menuView = "main"; refresh() })}>
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                              <path d="M15 6l-6 6 6 6" />
                            </svg>
                            <span>Connectors</span>
                          </button>
                          <hr />
                          <input
                            class="cp-conn-search"
                            type="search"
                            placeholder="Search connectors"
                            aria-label="Search connectors"
                            value={drawerSearch}
                            mix={on("input", (event) => {
                              drawerSearch = event.currentTarget.value
                              refresh()
                            })}
                          />
                          <div class="cp-conn-list">
                            {connectorDirectory()}
                          </div>
                          <hr />
                          <a class="cp-item" role="menuitem" href="/settings?apps=1" mix={on("click", close)}>
                            <span>Manage connectors</span>
                            <svg class="cp-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                              <path d="M9 6l6 6-6 6" />
                            </svg>
                          </a>
                        </>
                      ) : (
                        <>
                      <button class="cp-item" type="button" role="menuitem" mix={on("click", openConnectors)}>
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M9 3v5M15 3v5M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0V8zM12 17v4" />
                        </svg>
                        <span>Connectors</span>
                        <svg class="cp-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M9 6l6 6-6 6" />
                        </svg>
                      </button>
                      {canAttach ? (
                        <button class="cp-item" type="button" role="menuitem" mix={on("click", () => fileInput?.click())}>
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <path d="M20 11.5l-8.2 8.2a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8" />
                          </svg>
                          <span>Add files</span>
                        </button>
                      ) : null}
                      <hr />
                      {tools.map((tool) => {
                        const on_ = !toolsOff.has(tool.id)
                        return (
                          <button
                            class="cp-item"
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={on_ ? "true" : "false"}
                            mix={on("click", () => toggleTool(tool.id))}
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                              {tool.icon.map((d) => (
                                <path d={d} />
                              ))}
                            </svg>
                            <span>{tool.label}</span>
                            <svg class="cp-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                              <path d="M5 12.5l4.5 4.5L19 7.5" />
                            </svg>
                          </button>
                        )
                      })}
                        </>
                      )}
                    </div>
                  ) : null}
                  <input
                    class="cp-file-input"
                    type="file"
                    multiple
                    tabindex={-1}
                    aria-hidden="true"
                    accept="text/*,.csv,.tsv,.json,.md,.log,.yaml,.yml,.xml,.sql,.py,.js,.ts,.tsx,.jsx,.html,.css,.sh,.toml,.ini,.txt"
                    mix={[
                      ref((node) => {
                        fileInput = node
                      }),
                      on("change", (event) => {
                        void attachFiles((event.currentTarget as HTMLInputElement).files)
                      }),
                    ]}
                  />
                </div>
                <input
                  class="cp-input"
                  type="text"
                  maxLength={2000}
                  placeholder={mode === "chat" ? "Ask anything…" : "Describe a task…"}
                  aria-label={mode === "chat" ? "Message" : "Cowork"}
                  disabled={inputDisabled}
                  mix={[
                    on("input", (event) => {
                      if (mode === "chat") chatDraft = event.currentTarget.value
                      else taskDraft = event.currentTarget.value
                      refresh()
                    }),
                    ref((node) => {
                      input = node
                      node.value = draft()
                    }),
                  ]}
                />
                <div class="cp-keys">
                  <button
                    class="cp-go"
                    type="submit"
                    aria-label={mode === "chat" ? "Send message" : "Preview cowork"}
                    title={mode === "chat" ? "Send" : "Preview cowork"}
                    disabled={inputDisabled}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M12 19V5" />
                      <path d="M5 12l7-7 7 7" />
                    </svg>
                  </button>
                </div>
              </form>
            ) : null}
            {attachments.length || uploading ? (
              <div class="cp-files" aria-label="Attached files">
                {attachments.map((file) => (
                  <span class="cp-file">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
                      <path d="M14 3v5h5" />
                    </svg>
                    <span class="cp-file-name" title={file.name}>{file.name}</span>
                    <span class="cp-file-size">{fmtSize(file.size)}</span>
                    <button class="cp-file-x" type="button" aria-label={"Remove " + file.name} mix={on("click", () => removeAttachment(file.id))}>
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
                        <path d="M6 6l12 12M18 6L6 18" />
                      </svg>
                    </button>
                  </span>
                ))}
                {uploading ? <span class="cp-file busy">{"Attaching…"}</span> : null}
              </div>
            ) : null}
            <p class={hint ? (hintIsError ? "cp-hint on err" : "cp-hint on") : "cp-hint"} role="status">
              {hint}
            </p>
            <section
              class="cp-list"
              aria-live="polite"
              aria-label={mode === "chat" ? "Conversation" : "Cowork"}
              mix={ref((node) => {
                listEl = node
              })}
            >
              {mode === "chat" ? chatView() : taskView()}
            </section>
          </div>
        </div>
      </>
    )
  }
})
