// The apps the Console shows first: the ones most people connect. They are Composio toolkit slugs.
export const COMMON_CONNECTORS: { slug: string; name: string }[] = [
  { slug: "gmail", name: "Gmail" },
  { slug: "googlecalendar", name: "Google Calendar" },
  { slug: "googledrive", name: "Google Drive" },
  { slug: "googledocs", name: "Google Docs" },
  { slug: "googlesheets", name: "Google Sheets" },
  { slug: "slack", name: "Slack" },
  { slug: "notion", name: "Notion" },
  { slug: "github", name: "GitHub" },
  { slug: "outlook", name: "Outlook" },
  { slug: "one_drive", name: "OneDrive" },
  { slug: "microsoft_teams", name: "Microsoft Teams" },
  { slug: "linear", name: "Linear" },
  { slug: "jira", name: "Jira" },
  { slug: "asana", name: "Asana" },
  { slug: "trello", name: "Trello" },
  { slug: "hubspot", name: "HubSpot" },
  { slug: "salesforce", name: "Salesforce" },
  { slug: "dropbox", name: "Dropbox" },
  { slug: "zoom", name: "Zoom" },
  { slug: "airtable", name: "Airtable" },
  { slug: "clickup", name: "ClickUp" },
  { slug: "calendly", name: "Calendly" },
  { slug: "stripe", name: "Stripe" },
  { slug: "figma", name: "Figma" },
  { slug: "zendesk", name: "Zendesk" },
]

export interface ConnectorRow {
  slug: string
  name: string
  connected: boolean
  common: boolean
  noAuth: boolean
  // False when the person's plan cannot connect this app (Free is limited to a short list).
  available: boolean
}

// Pure so it can be tested: common apps come first in curated order, then the rest of the catalog alphabetically.
export function pickConnectors(opts: {
  catalog: readonly { slug: string; name: string; noAuth?: boolean }[] | null
  scope: readonly string[] | null
  connected: ReadonlySet<string>
}): ConnectorRow[] {
  const catalog: readonly { slug: string; name: string; noAuth?: boolean }[] = opts.catalog?.length ? opts.catalog : COMMON_CONNECTORS
  const bySlug = new Map(catalog.map((app) => [app.slug.toLowerCase(), app]))
  const commonSlugs = new Set(COMMON_CONNECTORS.map((app) => app.slug))
  const common = COMMON_CONNECTORS.flatMap((app) => {
    const entry = bySlug.get(app.slug)
    return entry ? [entry] : []
  })
  const more = catalog
    .filter((app) => !commonSlugs.has(app.slug.toLowerCase()))
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
  const allowed = opts.scope === null ? null : new Set(opts.scope.map((slug) => slug.toLowerCase()))
  return [...common, ...more].map((app) => {
    const slug = app.slug.toLowerCase()
    return {
      slug,
      name: app.name,
      connected: opts.connected.has(slug),
      common: commonSlugs.has(slug),
      noAuth: app.noAuth === true,
      available: allowed === null || allowed.has(slug),
    }
  })
}
