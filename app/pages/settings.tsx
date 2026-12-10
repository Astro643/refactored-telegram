import type { Handle } from "remix/component"

import type { PageMeta } from "../lib/page.ts"
import { Layout } from "../ui/chrome.tsx"
import { SubmitButton } from "../ui/submit-button.tsx"

export const meta: PageMeta = {
  title: "Settings · Controller",
  robots: "noindex",
  styles: ["/site.css"],
}

export interface SettingsPageProps {
  email: string
  plan: "trial" | "free"
  guildName: string | null
  runCount: number
  // Connected apps (Composio). null when the feature is off or could not be read; otherwise one row per offered app.
  apps: { toolkit: string; connected: boolean; noAuth?: boolean }[] | null
  // Open-access mode only: every toolkit Composio offers, for the connect picker's autocomplete.
  appCatalog?: { slug: string; name: string; noAuth?: boolean }[] | null
  // True only when the connector scope is open to any catalog app; user plans are normally list-scoped.
  appCatalogOpen?: boolean
  appsError?: boolean
  notice?: string
  error?: string
}

const APP_NAMES: Record<string, string> = {
  gmail: "Gmail",
  googlecalendar: "Google Calendar",
  googledrive: "Google Drive",
  github: "GitHub",
  slack: "Slack",
  notion: "Notion",
  linear: "Linear",
}
const appName = (toolkit: string) => APP_NAMES[toolkit] ?? toolkit
// Last-resort label for a slug nobody gave a name: "my_app" -> "My app".
const humanize = (slug: string) => {
  const words = slug.replace(/[_-]+/g, " ").trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : slug
}


export function SettingsPage(handle: Handle<SettingsPageProps>) {
  return () => {
    const p = handle.props
    return (
      <Layout>
        <div class="page welcome">
          <h1>{"Settings"}</h1>
          <p class="lead">{"Your account, your connected server, and your data."}</p>
          {p.notice ? <p class="auth-ok">{p.notice}</p> : null}
          {p.error ? <p class="auth-err">{p.error}</p> : null}

          <section class="wl-card" aria-labelledby="st-account">
            <h2 id="st-account">{"Account"}</h2>
            <p>
              <code>{p.email}</code>
              {` · ${p.plan === "trial" ? "Trial" : "Free"} plan · `}
              <a href="/plan">{"change plan"}</a>
              {" · "}
              <a href="/welcome">{"replay onboarding"}</a>
            </p>
            <form method="post" action="/settings/change-email" class="wl-stack">
              <label class="wl-label">
                {"New email"}
                <input type="email" name="email" autoComplete="email" required />
              </label>
              <label class="wl-label">
                {"Password"}
                <input type="password" name="password" autoComplete="current-password" required />
              </label>
              <SubmitButton buttonClass="btn btn-sm" label="Change email" pendingLabel="Sending…" />
            </form>
          </section>

          <section class="wl-card" aria-labelledby="st-server">
            <h2 id="st-server">{"Connected server"}</h2>
            {p.guildName ? (
              <>
                <p>{`Connected to ${p.guildName}. Disconnecting stops it acting there; the bot stays in your server until you remove it in Discord.`}</p>
                <form method="post" action="/settings/unlink">
                  <SubmitButton buttonClass="btn btn-sm" label="Disconnect server" pendingLabel="Disconnecting…" />
                </form>
              </>
            ) : (
              <p>
                {"No server connected. "}
                <a href="/welcome#connect">{"Connect one"}</a>
                {"."}
              </p>
            )}
          </section>

          {p.apps ? (
            <section class="wl-card" id="apps" aria-labelledby="st-apps">
              <h2 id="st-apps">{"Connectors"}</h2>
              <p>
                {"Connectors let Controller read and act in your own accounts. It always asks before anything that could change something, such as sending, creating or deleting. Disconnecting removes the sign-in from Composio, the service that holds it."}
              </p>
              {p.plan === "free" ? <p>{"Free includes a few connectors. Trial includes 25 popular connectors and can request others from the Console."}</p> : null}
              {p.appsError ? <p class="auth-err">{"Could not load your apps right now."}</p> : null}
              <ul class="wl-app-grid">
                {p.apps.map((app) => {
                  const name =
                    p.appCatalog?.find((entry) => entry.slug === app.toolkit)?.name ?? appName(app.toolkit)
                  const label = name === app.toolkit ? humanize(app.toolkit) : name
                  return (
                    <li key={app.toolkit} class="wl-app">
                      <span class="wl-app-name" title={app.toolkit}>{label}</span>
                      {app.noAuth ? null : app.connected ? (
                        <form method="post" action="/settings/apps/disconnect" class="wl-inline">
                          <input type="hidden" name="toolkit" value={app.toolkit} />
                          <SubmitButton buttonClass="btn btn-sm" label="Disconnect" pendingLabel="Disconnecting…" />
                        </form>
                      ) : (
                        // Every unconnected row here is one the plan may use (Free sees only its allowed
                        // apps), so Connect always applies. A link, not a form: the sign-in happens on
                        // another site, which a form post's redirect may not reach.
                        <a class="btn btn-sm" href={`/settings/apps/connect?app=${encodeURIComponent(app.toolkit)}`}>
                          {"Connect"}
                        </a>
                      )}
                    </li>
                  )
                })}
              </ul>
              {p.appCatalog?.length && p.appCatalogOpen ? (
                // Open access: pick any Composio app by name. The datalist gives autocomplete without JS;
                // the connect route is a GET link, so a plain get-form reaches it same-origin.
                <form method="get" action="/settings/apps/connect" class="wl-stack">
                  <label class="wl-label">
                    {"Search apps"}
                    <input type="text" name="app" list="app-catalog" placeholder="app name or slug" autoComplete="off" required />
                    <datalist id="app-catalog">
                      {p.appCatalog.map((entry) => (
                        <option key={entry.slug} value={entry.name}>
                          {entry.noAuth ? "No sign-in needed" : ""}
                        </option>
                      ))}
                    </datalist>
                  </label>
                  <div>
                    <button class="btn btn-sm" type="submit">
                      {"Connect"}
                    </button>
                  </div>
                </form>
              ) : null}
            </section>
          ) : null}

          <section class="wl-card" aria-labelledby="st-export">
            <h2 id="st-export">{"Download your data"}</h2>
            <p>
              {"A JSON file with your account details, your connected server, and every run we still hold (prompts, plans, steps and results)."}
            </p>
            <p>
              <a class="btn btn-sm" href="/settings/export" download="controller-data.json">{"Download my data"}</a>
            </p>
          </section>

          <section class="wl-card" aria-labelledby="st-runs">
            <h2 id="st-runs">{"Delete run history"}</h2>
            <p>
              {`You have ${p.runCount} stored run${p.runCount === 1 ? "" : "s"}. Deleting removes your prompts, plans, step logs and results. A run that is still going is cancelled first. This can't be undone, and it doesn't change anything already done in Discord.`}
            </p>
            <form method="post" action="/settings/delete-runs" class="wl-inline">
              <label class="wl-check">
                <input type="checkbox" name="confirm" value="yes" required />
                {"Delete all my run history"}
              </label>
              <SubmitButton buttonClass="btn btn-sm wl-danger" label="Delete history" pendingLabel="Deleting…" />
            </form>
          </section>

          <section class="wl-card wl-danger-zone" aria-labelledby="st-delete">
            <h2 id="st-delete">{"Delete account"}</h2>
            <p>
              {"Permanently deletes your account, run history, server connection and sign-in sessions. Running work is cancelled. It can't be undone."}
            </p>
            <form method="post" action="/settings/delete-account" class="wl-stack">
              <label class="wl-label">
                {"Password"}
                <input type="password" name="password" autoComplete="current-password" required />
              </label>
              <label class="wl-label">
                {"Type DELETE to confirm"}
                <input name="confirm" autoComplete="off" spellcheck={false} placeholder="DELETE" required />
              </label>
              <SubmitButton buttonClass="btn btn-sm wl-danger" label="Delete my account" pendingLabel="Deleting…" />
            </form>
          </section>

          <form method="post" action="/logout" class="account-out">
            <SubmitButton buttonClass="btn btn-sm" label="Sign out" pendingLabel="Signing out…" />
          </form>
        </div>
      </Layout>
    )
  }
}
