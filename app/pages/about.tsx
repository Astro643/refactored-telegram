import type { PageMeta } from "../lib/page.ts"
import { CONSOLE, ContactLine, Layout, PREFETCH } from "../ui/chrome.tsx"
import { CONSOLE_PATH } from "../ui/paths.ts"

export const meta: PageMeta = {
  title: "About · Controller",
  description: "Why I built Controller, what I put first, and what comes next.",
  styles: ["/site.css"],
}

export function AboutPage() {
  return () => (
    <Layout>
      <div class="page">
        <h1>About</h1>
        <p class="lead">Why I built Controller, what I put first, and what comes next.</p>
        <div class="cta">
          <a class="btn btn-primary" href={CONSOLE_PATH} {...CONSOLE}>Open Console</a>
          <a class="btn" href="/docs" {...PREFETCH}>Read the docs</a>
        </div>
      </div>

      <div class="prose">
        <h2>Why it exists</h2>
        <p>
          Most Discord bots do one simple thing at a time: you run a command and get a response. I wanted agents that
          can take a goal end to end — research it on the web, work through your connected apps, run code in a sandbox,
          and carry out Discord actions — all described in plain language.
        </p>
        <p>
          Controller is that. An agent works out the plan, and a durable run carries it out step by step while you watch
          and approve the risky parts.
        </p>
        <p>
          I'm Allen, the independent developer behind Controller. You can reach me at <ContactLine />.
        </p>

        <h2>Safety comes first</h2>
        <p>
          It can change a real server, so the limits live in the code that runs each step, not just in the AI's
          instructions.
        </p>
        <ul>
          <li>
            <b>You approve the risky steps.</b> Deleting channels or roles, kicking or banning members, changing
            permissions, every HTTP request and any connected-app write pause until you approve them.
          </li>
          <li>
            <b>Checked and capped.</b> Discord inputs are validated before they are sent, the tools only act on the one
            configured server, and a run is limited to 12 steps.
          </li>
          <li>
            <b>Isolated by default.</b> Shell commands run in a sandbox made for one request and removed when it ends.
          </li>
        </ul>
        <p>
          Outside content such as web pages and messages is treated as data rather than instructions, but AI can still
          be fooled, which is why the approval step matters. The full list is in the <a href="/docs#safety">Docs</a>.
        </p>

        <h2>What’s next</h2>
        <p>
          Controller is live, including connected apps, research tools and scheduled runs. The ongoing focus is
          reliability: making the agent safer, clearer and more predictable as it works.
        </p>
      </div>
    </Layout>
  )
}
