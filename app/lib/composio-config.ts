// The parts of the Composio integration that need no SDK: is it configured, which apps each plan may
// connect, how people are named on Composio's side, and which apps to tell the planner about. Kept
// separate from composio.ts so importing this never loads the SDK (composio.ts is loaded on demand,
// only when a connected-app feature is actually used).

const DEFAULT_FREE_TOOLKITS = ["gmail", "googlecalendar", "googledrive", "notion"]
export const TRIAL_TOOLKITS = [
  "gmail",
  "googlecalendar",
  "googledrive",
  "googledocs",
  "googlesheets",
  "slack",
  "notion",
  "github",
  "outlook",
  "one_drive",
  "microsoft_teams",
  "linear",
  "jira",
  "asana",
  "trello",
  "hubspot",
  "salesforce",
  "dropbox",
  "zoom",
  "airtable",
  "clickup",
  "calendly",
  "stripe",
  "figma",
  "zendesk",
]

export const composioEnabled = () => Boolean(process.env.COMPOSIO_API_KEY)

const parseToolkitList = (raw: string): string[] => {
  const clean = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => /^[a-z0-9_]{2,40}$/.test(entry))
  return [...new Set(clean)]
}

// COMPOSIO_TOOLKITS can narrow Trial access, but never expand it beyond the curated list.
export function allowedToolkits(): string[] {
  const raw = process.env.COMPOSIO_TOOLKITS?.trim()
  if (!raw || raw === "*") return [...TRIAL_TOOLKITS]
  const configured = new Set(parseToolkitList(raw))
  return TRIAL_TOOLKITS.filter((slug) => configured.has(slug))
}

// Free plan scope: COMPOSIO_FREE_TOOLKITS, defaulting to a small safe set (personal productivity —
// Gmail reads/writes still need approval like every other write). Set it to a comma list to change
// the set, or to "" for no free access.
export function freeToolkits(): string[] {
  const raw = process.env.COMPOSIO_FREE_TOOLKITS
  if (raw === undefined) return [...DEFAULT_FREE_TOOLKITS]
  return parseToolkitList(raw)
}

export type ComposioActor = "free" | "trial" | "operator"

// What a plan may connect and use: null = the whole Composio catalog; a list = only those slugs.
// Only the operator can use the full catalog. Trial is capped at its allowlist; Free keeps its own scope.
export function composioScope(actor: ComposioActor): string[] | null {
  if (actor === "operator") return null
  if (actor === "trial") return allowedToolkits()
  return freeToolkits()
}

// What Composio calls this person. Prefixed so these ids can never collide with another product sharing the project.
export const composioUserId = (userId: string) => `controller_${userId}`

// The connected apps to tell the planner about: undefined when connected apps are not on offer for this run (not
// configured, or the operator key which has no person), otherwise the connected app slugs (possibly none) filtered
// to what the plan may use. A failed lookup counts as "none connected" so a Composio outage never blocks planning;
// the tools check again before they run.
export async function appsForPlanning(userId: string, actor: ComposioActor): Promise<{ usable: string[]; connectable: string[] } | undefined> {
  if (!composioEnabled() || actor === "operator") return undefined
  const scope = composioScope(actor)
  try {
    return await (await import("./composio.ts")).planningApps(userId, scope)
  } catch {
    return { usable: [], connectable: [] }
  }
}
