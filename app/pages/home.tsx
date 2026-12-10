import type { PageMeta } from "../lib/page.ts"
import { inviteHref } from "../lib/site-config.ts"
import { CONSOLE, Layout, PREFETCH } from "../ui/chrome.tsx"
import { CONSOLE_PATH } from "../ui/paths.ts"

export const meta: PageMeta = {
  title: "Controller · Agents that research, build and deliver",
  description:
    "Describe a goal in plain language, review the plan, and an AI agent researches the web, runs code in a sandbox, drives a browser and uses your apps, step by step, with your approval on anything risky.",
  styles: ["/site.css"],
}

const PARTS = [
  [
    "A dedicated agent per request",
    "Every request gets its own AI agent. It drafts a plan for you to review, then works step by step, reading each result before choosing the next. The default agent model runs on our Modal-hosted endpoint; see the Privacy Policy for how model and tool providers may process request data.",
  ],
  [
    "Durable runs",
    "Each request runs as a durable run. It can pause for your approval or work for minutes, and it keeps going after you close the Console, even across a server restart.",
  ],
  [
    "Limits in code, not just prompts",
    "The agent proposes, deterministic code checks. Inputs are validated, every tool runs inside your plan's limits, and risky steps wait for your approval.",
  ],
  [
    "Visible end to end",
    "Live progress for every run, step by step, as it happens, plus a live system status card in the corner of the site.",
  ],
] as const

const CAPABILITIES = [
  [
    "Deep research",
    "One objective in, a cited report out. A research run reads widely, cross-checks what it finds and hands back a markdown report with its sources. Everyday web search is built on a paid search API, never scraped results.",
  ],
  [
    "Research in parallel",
    "Read-only lookups run in parallel batches. On the Trial plan a cluster of them goes to a helper agent with its own context, so broad questions finish sooner and the main run stays focused.",
  ],
  [
    "A real sandbox",
    "Every run gets an isolated sandbox with a full shell. Run code, install packages, crunch files and read the output, with every command syntax-checked first. Trial opens the internet and allows longer commands.",
  ],
  [
    "A real browser",
    "Trial runs can drive a headless browser: open pages, read what actually renders and follow links. It asks you first whenever the run has read content from outside.",
  ],
  [
    "Your own apps",
    "Connect mail, calendar, drive and notes from your plan's connector list, and let a run read and act inside them. Reads go straight through; anything that writes asks you first.",
  ],
  [
    "Scheduled runs",
    "Write “every friday at 5pm: …” and it becomes a recurring run. Schedules are parsed by code, never guessed by a model, and every scheduled run stays inside your daily caps.",
  ],
] as const

const SAFEGUARDS = [
  ["Preview first.", "You see the agent's plan before anything runs, and unclear requests get a question instead of an action."],
  [
    "You approve the risky steps.",
    "Anything that writes to a connected app, and anything destructive or hard to undo, pauses until you approve it.",
  ],
  [
    "Outside content is treated as untrusted.",
    "Once a run has read web pages or other outside text, the browser and the open-internet shell ask before they act, in case that text is trying to steer them.",
  ],
  ["Fails safe.", "If the model endpoint is unavailable, the request fails rather than guessing."],
  ["Cancel any time.", "Stop a run from the Console whenever you like. Steps that already ran are not undone."],
  [
    "Capped.",
    "A single run is limited to 12 steps, with daily run and sandbox-minute caps on every plan, so one mistake cannot snowball.",
  ],
] as const

const STEPS = [
  ["Sign in", "Create an account and pick a plan: a 30-day Trial with everything, or Free with the core tools."],
  ["State the goal", "Write it the way you would tell a person, then review the plan. No commands to learn."],
  ["Let it run", "The agent works through the plan one step at a time, pauses for your approval on risky steps, and the progress updates live."],
] as const

function Cta() {
  return () => (
    <div class="cta">
      <a class="btn btn-primary" href={CONSOLE_PATH} {...CONSOLE}>Open Console</a>
      <a class="btn" href="/docs" {...PREFETCH}>Read the docs</a>
    </div>
  )
}

/** Headline block for the left rail. One oversized mark behind the type is the only decoration. */
function HomeRail() {
  return () => (
    <>
      <a class="rail-pill" href="/announcements" {...PREFETCH}>
        <span>Live</span>
        <span class="bar" aria-hidden="true">|</span>
        <b>Announcements</b>
        <span aria-hidden="true">→</span>
      </a>
      <h1 class="rail-title">
        Agents that
        <br />
        research, build
        <br />
        <span class="dim">and deliver.</span>
      </h1>
      <p class="rail-text">
        State a goal. A dedicated agent researches the web, runs code in a sandbox, uses a real browser and your own
        apps, and stops for your approval before anything risky.
      </p>
      <div class="cta">
        {inviteHref ? (
          <>
            <a class="btn btn-primary" href={inviteHref}>Add to Discord</a>
            <a class="btn" href={CONSOLE_PATH} {...CONSOLE}>Open Console</a>
          </>
        ) : (
          <>
            <a class="btn btn-primary" href={CONSOLE_PATH} {...CONSOLE}>Open Console</a>
            <a class="btn" href="/docs" {...PREFETCH}>Read the docs</a>
          </>
        )}
      </div>
      <div class="showcase" aria-hidden="true">
        <span class="glyph glyph-a"><i /></span>
        <div class="run-trace">
          <div class="rt-head">
            <code class="rt-id">run_8f3a</code>
            <span class="rt-goal">Compare 3 vector databases, email a report</span>
            <span class="rt-state"><i />Needs approval</span>
          </div>
          <ol class="rt-steps">
            <li class="done"><i /><code>sandbox_research</code><span>vector database comparison</span><em>38s</em></li>
            <li class="done"><i /><code>sandbox_exec</code><span>python3 bench.py → results.csv</span><em>6.2s</em></li>
            <li class="wait">
              <i /><code>sandbox_browse</code><span>3 pricing pages</span>
              <div class="rt-actions"><u>Reject</u><b>Approve</b></div>
            </li>
            <li class="todo"><i /><code>composio_execute</code><span>gmail · send the report</span><em>queued</em></li>
          </ol>
          <div class="rt-log"><span>›</span> paused before opening the browser · 2 of 4 done<s /></div>
          <div class="rt-track">
            <b class="on" /><b class="on" /><b class="now" /><b /><b /><b /><b /><b /><b /><b /><b /><b />
          </div>
        </div>
        <span class="glyph glyph-b"><i /></span>
      </div>
    </>
  )
}

export function HomePage() {
  return () => (
    <Layout rail={<HomeRail />}>
      <section class="block first" id="intro">
        <div class="head">
          <h2>Overview</h2>
        </div>
        <p class="lead big">
          Give it a goal and get <b>agents that do the work.</b> A dedicated AI agent plans it, researches, runs code,
          decides each next step and acts, and a durable run keeps it going until it is done.
        </p>
        <div class="demo" role="group" aria-label="Example request">
          <div class="demo-bar">
            <span>Example request</span>
          </div>
          <div class="demo-body">
            <div class="bubble">Compare the three most popular vector databases, benchmark them on my sample data and send me a short report</div>
            <div class="row">
              <span class="badge s-completed">
                <i />
                Completed
              </span>
              <span class="mono">3 steps</span>
            </div>
            <div class="steps-mini">
              <div>
                <b>1</b> deep research, cited report <span class="done">· done</span>
              </div>
              <div>
                <b>2</b> run the benchmark in the sandbox <span class="done">· done</span>
              </div>
              <div>
                <b>3</b> write and send the comparison <span class="done">· done</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <div class="light-zone">
      <section class="block">
        <div class="head">
          <h2>Infrastructure, not another chatbot.</h2>
          <p>Four parts work together so a request can be checked, planned and finished without you babysitting it.</p>
        </div>
        <div class="cells two">
          {PARTS.map(([title, text]) => (
            <div class="cell" key={title}>
              <h3>{title}</h3>
              <p>{text}</p>
            </div>
          ))}
        </div>
      </section>

      <section class="block">
        <div class="head">
          <h2>What your agents can do.</h2>
          <p>Research it, run it, browse it, connect it. From one sentence.</p>
        </div>
        <div class="cells two">
          {CAPABILITIES.map(([title, text]) => (
            <div class="cell" key={title}>
              <h3>{title}</h3>
              <p>{text}</p>
            </div>
          ))}
        </div>
      </section>

      <section class="block">
        <div class="head">
          <h2>Three steps. No setup screens.</h2>
        </div>
        <div class="cells">
          {STEPS.map(([title, text], index) => (
            <div class="cell" key={title}>
              <span class="num">{"0" + String(index + 1)}</span>
              <h3>{title}</h3>
              <p>{text}</p>
            </div>
          ))}
        </div>
      </section>

      <section class="block">
        <div class="head">
          <h2>Autonomy with you in control.</h2>
          <p>Agents are only worth it if you can trust them. These protections are built in, not bolted on.</p>
        </div>
        <div class="plus-box">
          <ul class="plus-list">
            {SAFEGUARDS.map(([title, text]) => (
              <li key={title}>
                <span>
                  <b>{title}</b> {text}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      </div>

      <section class="band">
        <h2>Hand over your first goal.</h2>
        <p class="lead">Open the Console, describe the outcome, and review the plan before anything runs.</p>
        <Cta />
      </section>
    </Layout>
  )
}
