// Connected apps through Composio (https://composio.dev): the agent can read and act in a person's Gmail, GitHub,
// Google Calendar and so on, using accounts the PERSON connected themselves in Settings.
//
// Rules this file keeps (see also tool-rules.ts, which decides what needs approval):
//  - The model never picks whose account is used. Every call runs as the signed-in owner of the run
//    (`composioUserId`) against a connection that is ACTIVE for that owner, found here, not supplied by the model.
//  - Only apps on the signed-in plan's allowlist can be connected or used, and a tool is checked
//    against its real app (Composio's own record of the slug), not against how the model spelled it.
//  - Output is clipped and handed back as data; the runner marks the run tainted because it is text others wrote.
//
// The SDK is imported only here, and this file is loaded on demand (`await import`) so a deployment without a
// COMPOSIO_API_KEY never loads it.
import { Composio } from "@composio/core"
import type { AgentToolResult } from "./agent-tools.ts"
import { composioScope, composioUserId, type ComposioActor } from "./composio-config.ts"
import { COMPOSIO_SLUG, optionalString, requiredString } from "./tool-rules.ts"

export { composioEnabled, composioScope, composioUserId, type ComposioActor } from "./composio-config.ts"

const MAX_OUTPUT = 6000
const EXECUTE_TIMEOUT_MS = 30_000
const MAX_ARGUMENT_CHARS = 8000
const SEARCH_LIMIT = 8
const CONNECTION_CACHE_MS = 30_000

let sdk: Composio | null = null
function client(): Composio {
  if (!process.env.COMPOSIO_API_KEY) throw new Error("Connectors are not configured on this server.")
  sdk ??= new Composio({ apiKey: process.env.COMPOSIO_API_KEY })
  return sdk
}

const clip = (value: string, limit = MAX_OUTPUT) => value.slice(0, limit).trim()
const reason = (error: unknown) => clip(String((error as Error)?.message ?? error), 300)

export interface AppConnection {
  id: string
  toolkit: string
}

// Connections change rarely and are read on every plan, search and run, so remember them briefly. Anything that
// connects or disconnects an app drops the entry (`forget`).
const connectionCache = new Map<string, { at: number; items: AppConnection[] }>()
const forget = (userId: string) => connectionCache.delete(userId)

// `toolkits` scopes the result to a plan's allowed apps: an array filters to those slugs (even an
// empty one, which matches nothing); null/undefined returns every ACTIVE connection — disconnect and
// account deletion must see connections regardless of the current plan's scope.
export async function listConnections(userId: string, toolkits?: readonly string[] | null): Promise<AppConnection[]> {
  const cached = connectionCache.get(userId)
  if (cached && Date.now() - cached.at < CONNECTION_CACHE_MS) return cached.items
  const response = await client().connectedAccounts.list({ userIds: [composioUserId(userId)], statuses: ["ACTIVE"], limit: 100 })
  const allowed = toolkits == null ? null : new Set(toolkits.map((entry) => entry.toLowerCase()))
  const items = response.items
    .map((account) => ({ id: account.id, toolkit: String(account.toolkit?.slug ?? "").toLowerCase() }))
    .filter((account) => account.id && (!allowed || allowed.has(account.toolkit)))
  connectionCache.set(userId, { at: Date.now(), items })
  return items
}

export async function connectedToolkits(userId: string, toolkits?: readonly string[] | null): Promise<string[]> {
  return [...new Set((await listConnections(userId, toolkits)).map((connection) => connection.toolkit))]
}

// Apps the agent may actually use: real connections plus no-auth toolkits in scope (they need no
// sign-in). For the open catalog that is every no-auth app Composio has — fine for search, too noisy
// for the planner note, so callers choose.
// What the planner should know: `usable` apps work right now (connections + in-scope no-auth apps;
// for the open catalog just the real connections, the no-auth catalog is too big to list), and
// `connectable` apps the person could switch on in Settings (only meaningful for list-scoped plans).
export async function planningApps(userId: string, scope: readonly string[] | null): Promise<{ usable: string[]; connectable: string[] }> {
  if (scope === null) return { usable: await connectedToolkits(userId), connectable: [] }
  const usable = await usableToolkits(userId, scope)
  const connectable = scope.filter((slug) => !usable.includes(slug))
  return { usable, connectable }
}

export async function usableToolkits(userId: string, scope: readonly string[] | null): Promise<string[]> {
  const connected = await connectedToolkits(userId, scope ?? undefined)
  const noAuth = await noAuthSlugs(scope)
  return [...new Set([...connected, ...noAuth])]
}

const CATALOG_CACHE_MS = 10 * 60_000
let catalogCache: { at: number; items: { slug: string; name: string; noAuth: boolean }[] } | null = null

// Every toolkit Composio offers (open-access mode only). The catalog changes rarely, so it is cached;
// a failed fetch is not cached so the next Settings load retries. `noAuth` marks apps that need no
// sign-in at all — their tools run without a connected account.
export async function toolkitCatalog(): Promise<{ slug: string; name: string; noAuth: boolean }[]> {
  if (catalogCache && Date.now() - catalogCache.at < CATALOG_CACHE_MS) return catalogCache.items
  // The SDK's list response is a bare array (its next_cursor is dropped in the transform), so ask
  // for a large page in one call rather than paginate.
  const page = await client().toolkits.get({ limit: 1000, sortBy: "alphabetically" })
  const items = page
    .filter((toolkit) => toolkit.slug && toolkit.name)
    .map((toolkit) => ({ slug: toolkit.slug.toLowerCase(), name: toolkit.name, noAuth: toolkit.noAuth === true }))
    .sort((a, b) => a.name.localeCompare(b.name))
  catalogCache = { at: Date.now(), items }
  return items
}

// Slugs in `scope` that need no connected account (null scope = every no-auth toolkit Composio has).
async function noAuthSlugs(scope: readonly string[] | null): Promise<Set<string>> {
  try {
    const catalog = await toolkitCatalog()
    return new Set(catalog.filter((entry) => entry.noAuth && (scope === null || scope.includes(entry.slug))).map((entry) => entry.slug))
  } catch {
    return new Set() // catalog unreachable: treat everything as auth-required (the safe default)
  }
}

// authConfig ids are durable; remembering them saves a list+maybe-create round trip on every connect.
const authConfigCache = new Map<string, string>()

// Starts the hosted sign-in for one app and returns the address to send the person to. Composio sends them back to
// `callbackUrl` with ?status=success or ?status=failed.
export async function startConnection(userId: string, toolkit: string, callbackUrl: string, actor: ComposioActor): Promise<string> {
  const raw = toolkit.trim()
  const scope = composioScope(actor)
  let slug: string
  if (scope === null) {
    // Full catalog: accept a slug or the app's display name (the Settings picker submits names).
    const catalog = await toolkitCatalog()
    const needle = raw.toLowerCase()
    const match = catalog.find((entry) => entry.slug === needle) ?? catalog.find((entry) => entry.name.toLowerCase() === needle)
    if (!match) throw new Error("That app is not on Composio.")
    slug = match.slug
  } else {
    slug = raw.toLowerCase()
    if (!/^[a-z0-9_]{2,50}$/.test(slug)) throw new Error("That app is not available.")
    if (!scope.includes(slug)) throw new Error("That app is not available on your plan.")
  }
  if ((await noAuthSlugs(scope)).has(slug)) {
    throw new Error(`"${slug}" needs no sign-in — its tools already work without connecting an account.`)
  }
  const composio = client()
  let authConfigId = authConfigCache.get(slug)
  if (!authConfigId) {
    const existing = await composio.authConfigs.list({ toolkit: slug })
    authConfigId = existing.items[0]?.id ?? (await composio.authConfigs.create(slug, { type: "use_composio_managed_auth" })).id
    authConfigCache.set(slug, authConfigId)
  }
  const request = await composio.connectedAccounts.link(composioUserId(userId), authConfigId, { callbackUrl })
  forget(userId)
  if (!request.redirectUrl) throw new Error("Composio did not return a sign-in address.")
  return request.redirectUrl
}

// Removes one connection, but only if it really belongs to this person.
export async function disconnect(userId: string, accountId: string): Promise<boolean> {
  forget(userId)
  const mine = (await listConnections(userId)).some((connection) => connection.id === accountId)
  if (!mine) return false
  await client().connectedAccounts.delete(accountId)
  forget(userId)
  return true
}

// Account deletion: remove everything Composio holds for this person (OAuth tokens included), every status, not
// just the active ones. Returns how many connections were removed.
export async function deleteAllConnections(userId: string): Promise<number> {
  forget(userId)
  const composio = client()
  let removed = 0
  let cursor: string | null | undefined
  do {
    const page = await composio.connectedAccounts.list({ userIds: [composioUserId(userId)], limit: 100, ...(cursor ? { cursor } : {}) })
    for (const account of page.items) {
      await composio.connectedAccounts.delete(account.id)
      removed++
    }
    cursor = page.nextCursor
  } while (cursor)
  return removed
}

// What the Settings page shows. Full-catalog plans get only their real connections (the picker gets
// the catalog separately); list-scoped plans get one row per app they may connect, connected or not.
export async function appStatus(userId: string, actor: ComposioActor): Promise<{ toolkit: string; connectionId: string | null; noAuth?: boolean }[]> {
  const scope = composioScope(actor)
  const connections = await listConnections(userId, scope ?? undefined)
  if (scope === null) {
    return connections.map((connection) => ({ toolkit: connection.toolkit, connectionId: connection.id }))
  }
  const noAuth = await noAuthSlugs(scope)
  return scope.map((toolkit) => ({
    toolkit,
    connectionId: connections.find((connection) => connection.toolkit === toolkit)?.id ?? null,
    ...(noAuth.has(toolkit) ? { noAuth: true } : {}),
  }))
}

export async function searchTools(userId: string, args: Record<string, unknown>, actor: ComposioActor): Promise<AgentToolResult> {
  try {
    const query = requiredString(args, "query", 200)
    const wanted = optionalString(args, "toolkit", 40)?.toLowerCase()
    const scope = composioScope(actor)
    const connected = await usableToolkits(userId, scope)
    if (!connected.length) {
      return { ok: false, output: "No apps are connected. The person can connect them in Settings → Connectors." }
    }
    if (wanted && !connected.includes(wanted)) {
      return { ok: false, output: `"${wanted}" is not connected. Connectors: ${connected.join(", ")}.` }
    }
    const tools = await client().tools.getRawComposioTools({ search: query, toolkits: wanted ? [wanted] : connected, limit: SEARCH_LIMIT })
    if (!tools.length) return { ok: true, output: `No matching tools in ${wanted ?? connected.join(", ")}. Try different words.` }
    const lines = tools.map((tool) => {
      const required = tool.inputParameters?.required?.length ? ` | required: ${tool.inputParameters.required.join(", ")}` : ""
      return `${tool.slug} — ${clip(tool.description ?? tool.name, 160)}${required}`
    })
    return { ok: true, output: clip(lines.join("\n")) }
  } catch (error) {
    return { ok: false, output: `Could not search app tools: ${reason(error)}` }
  }
}

export async function executeTool(userId: string, args: Record<string, unknown>, actor: ComposioActor): Promise<AgentToolResult> {
  try {
    const slug = requiredString(args, "tool_slug", 100)
    if (!COMPOSIO_SLUG.test(slug)) return { ok: false, output: `"${slug}" is not a tool slug. Use composio_search_tools to find the exact one.` }
    const input = args.arguments === undefined ? {} : args.arguments
    if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, output: '"arguments" must be an object.' }
    if (JSON.stringify(input).length > MAX_ARGUMENT_CHARS) return { ok: false, output: `"arguments" is longer than ${MAX_ARGUMENT_CHARS} characters.` }

    const composio = client()
    // Which app owns this tool is Composio's answer, never the slug's spelling or the model's claim.
    const tool = await composio.tools.getRawComposioToolBySlug(slug)
    const toolkit = String(tool.toolkit?.slug ?? "").toLowerCase()
    // The app is still Composio's own record of the slug; the plan's scope decides which of those
    // toolkits this person may actually use.
    const scope = composioScope(actor)
    if (scope !== null && !scope.includes(toolkit)) {
      return { ok: false, output: `Tools from "${toolkit || "that app"}" are not available on your plan.` }
    }
    // No-auth toolkits run without a connected account; everything else needs an ACTIVE one for this person.
    const noAuth = (await noAuthSlugs(scope)).has(toolkit)
    const connection = noAuth
      ? undefined
      : (await listConnections(userId, scope ?? undefined)).find((entry) => entry.toolkit === toolkit)
    if (!noAuth && !connection) {
      return { ok: false, output: `${toolkit} is not connected. The person can connect it in Settings → Connectors.` }
    }

    const result = await composio.tools.execute(
      slug,
      {
        userId: composioUserId(userId),
        ...(connection ? { connectedAccountId: connection.id } : {}),
        arguments: input as Record<string, unknown>,
        ...(tool.version ? { version: tool.version } : { dangerouslySkipVersionCheck: true }),
      },
      { signal: AbortSignal.timeout(EXECUTE_TIMEOUT_MS) },
    )
    if (!result.successful) return { ok: false, output: clip(`${slug} failed: ${result.error ?? "unknown error"}`, 2000) }
    return { ok: true, output: clip(JSON.stringify(result.data, null, 2) ?? "Done.") }
  } catch (error) {
    // A write that timed out may still have happened; say so instead of implying it did not.
    return { ok: false, output: `App action failed (it may or may not have run — check the app before retrying): ${reason(error)}` }
  }
}
