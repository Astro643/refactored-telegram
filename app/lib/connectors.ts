// The apps the Console's "+" menu offers first: the ones most people connect. They are Composio toolkit slugs; the
// list is a little longer than the 20 shown so that a slug Composio does not carry can drop out without leaving a gap.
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
]

export const CONNECTORS_SHOWN = 20

export interface ConnectorRow {
  slug: string
  name: string
  connected: boolean
  // False when the person's plan cannot connect this app (Free is limited to a short list).
  available: boolean
}

// Pure so it can be tested: which of the common apps to show, given what Composio carries (null = unknown), what the
// plan may connect (null = everything) and what the person already has connected.
export function pickConnectors(opts: {
  catalog: ReadonlySet<string> | null
  scope: readonly string[] | null
  connected: ReadonlySet<string>
}): ConnectorRow[] {
  return COMMON_CONNECTORS.filter((app) => !opts.catalog || opts.catalog.has(app.slug))
    .slice(0, CONNECTORS_SHOWN)
    .map((app) => ({
      slug: app.slug,
      name: app.name,
      connected: opts.connected.has(app.slug),
      available: opts.scope === null || opts.scope.includes(app.slug),
    }))
}
