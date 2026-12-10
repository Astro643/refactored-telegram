import * as assert from "remix/assert"
import { describe, it } from "remix/test"

import { parseAgentToolCall, agentToolGuide, PREMIUM_TOOLS } from "../app/lib/agent-tools.ts"
import { allowedToolkits, composioScope, composioUserId, freeToolkits, TRIAL_TOOLKITS } from "../app/lib/composio-config.ts"
import { describeCall, isReadOnlyComposioSlug, requiresApproval, taintsRun } from "../app/lib/tool-rules.ts"

const execute = (slug: string, args: Record<string, unknown> = {}) => ({
  tool: "composio_execute" as const,
  label: "do a thing",
  arguments: { tool_slug: slug, arguments: args },
})

describe("isReadOnlyComposioSlug", () => {
  it("accepts actions that only read", () => {
    for (const slug of ["GMAIL_FETCH_EMAILS", "GITHUB_LIST_ISSUES", "GOOGLECALENDAR_GET_EVENT", "NOTION_SEARCH_PAGES"]) {
      assert.equal(isReadOnlyComposioSlug(slug), true, slug)
    }
  })

  it("treats anything that writes as a write", () => {
    for (const slug of ["GMAIL_SEND_EMAIL", "GITHUB_CREATE_AN_ISSUE", "SLACK_DELETE_MESSAGE", "NOTION_UPDATE_PAGE"]) {
      assert.equal(isReadOnlyComposioSlug(slug), false, slug)
    }
  })

  it("is not fooled by a read verb sitting next to a write word", () => {
    assert.equal(isReadOnlyComposioSlug("GMAIL_GET_AND_DELETE_EMAIL"), false)
    assert.equal(isReadOnlyComposioSlug("GITHUB_LIST_AND_CLOSE_ISSUES_THEN_COMMENT"), false)
  })

  it("treats unknown verbs and malformed slugs as writes", () => {
    for (const slug of ["GMAIL_EMAIL", "gmail_fetch_emails", "GMAIL", "", "GET_EMAILS ; rm -rf", undefined, 42, null]) {
      assert.equal(isReadOnlyComposioSlug(slug), false, String(slug))
    }
  })
})

describe("requiresApproval for connected apps", () => {
  it("asks before any write, whatever the model's label says", () => {
    assert.equal(requiresApproval("composio_execute", execute("GMAIL_SEND_EMAIL").arguments), true)
  })

  it("lets plain reads run, tainted or not", () => {
    const read = execute("GMAIL_FETCH_EMAILS").arguments
    assert.equal(requiresApproval("composio_execute", read), false)
    assert.equal(requiresApproval("composio_execute", read, { tainted: true, openNetwork: true }), false)
  })

  it("asks when the slug is missing or not a string", () => {
    assert.equal(requiresApproval("composio_execute", {}), true)
    assert.equal(requiresApproval("composio_execute", { tool_slug: ["GMAIL_FETCH_EMAILS"] }), true)
  })

  it("never needs approval to search for tools", () => {
    assert.equal(requiresApproval("composio_search_tools", { query: "send email" }), false)
  })
})

describe("connected apps in the rest of the rules", () => {
  it("marks the run tainted, because app content was written by others", () => {
    assert.equal(taintsRun("composio_execute"), true)
    assert.equal(taintsRun("composio_search_tools"), true)
  })

  it("is not plan-gated as a tool — the per-plan app scope is enforced per call in composio.ts", () => {
    // Free users get a limited app list (composioScope), so the tools themselves must reach free runs;
    // only sandbox_browse stays Trial-only.
    assert.equal(PREMIUM_TOOLS.has("composio_execute"), false)
    assert.equal(PREMIUM_TOOLS.has("composio_search_tools"), false)
    assert.equal(PREMIUM_TOOLS.has("sandbox_browse"), true)
  })

  it("is accepted by the tool parser", () => {
    assert.ok(parseAgentToolCall(execute("GMAIL_FETCH_EMAILS")))
    assert.ok(parseAgentToolCall({ tool: "composio_search_tools", label: "find", arguments: { query: "email" } }))
  })

  it("is only described to the model when it is on offer", () => {
    assert.equal(agentToolGuide().includes("composio_execute"), false)
    assert.equal(agentToolGuide({ composio: true }).includes("composio_execute"), true)
    // The Discord closing paragraph still comes last.
    assert.ok(agentToolGuide({ composio: true }).trimEnd().endsWith("Prefer read-only tools before making changes."))
  })

  it("shows Free users Code and Web search but not Trial-only Browser or Deep research", () => {
    const guide = agentToolGuide({ plan: "free" })
    assert.ok(guide.includes("- sandbox_exec:"))
    assert.ok(guide.includes("- sandbox_web_search:"))
    assert.equal(guide.includes("- sandbox_browse:"), false)
    assert.equal(guide.includes("- sandbox_research:"), false)
  })

  it("omits switched-off tools from the guide while keeping enabled tools", () => {
    const guide = agentToolGuide({ without: ["sandbox_exec", "sandbox_web_search"] })
    assert.equal(guide.includes("- sandbox_exec:"), false)
    assert.equal(guide.includes("- sandbox_web_search:"), false)
    assert.ok(guide.includes("- sandbox_browse:"))
  })

  it("keeps live web search and research available when Browser is switched off", () => {
    const guide = agentToolGuide({ plan: "full", without: ["sandbox_browse"] })
    assert.ok(guide.includes("- sandbox_web_search: search the current public web"))
    assert.ok(guide.includes("works independently of sandbox_browse"))
    assert.ok(guide.includes("- sandbox_research: deep web research through Parallel's task API"))
    assert.equal(guide.includes("- sandbox_browse:"), false)
  })
})

describe("approval card for connected apps", () => {
  it("shows the real slug and arguments, not the model's label", () => {
    const card = describeCall(execute("GMAIL_SEND_EMAIL", { to: "boss@example.com", body: "hi" }))
    assert.ok(card.startsWith("GMAIL_SEND_EMAIL"))
    assert.ok(card.includes("boss@example.com"))
    assert.equal(card.includes("do a thing"), false)
  })

  it("clips a very long payload but says how long it was", () => {
    const card = describeCall(execute("GMAIL_SEND_EMAIL", { body: "x".repeat(5000) }))
    assert.ok(card.length < 900)
    assert.ok(card.includes("…"))
    assert.ok(/arguments \(\d+ chars\)/.test(card))
  })
})

describe("composio config", () => {
  it("names people with a prefix of our own", () => {
    assert.equal(composioUserId("abc"), "controller_abc")
  })

  it("keeps only sane toolkit slugs from COMPOSIO_TOOLKITS", () => {
    const before = process.env.COMPOSIO_TOOLKITS
    try {
      process.env.COMPOSIO_TOOLKITS = " Gmail, github ,bad slug!,,x,gmail"
      assert.deepEqual(allowedToolkits(), ["gmail", "github"])
    } finally {
      if (before === undefined) delete process.env.COMPOSIO_TOOLKITS
      else process.env.COMPOSIO_TOOLKITS = before
    }
  })

  it("scopes Trial to its allowlist and Free to its existing fixed list", () => {
    const toolkits = process.env.COMPOSIO_TOOLKITS
    const free = process.env.COMPOSIO_FREE_TOOLKITS
    try {
      delete process.env.COMPOSIO_TOOLKITS
      delete process.env.COMPOSIO_FREE_TOOLKITS
      // Trial unset or "*" still means only the 25 curated connectors.
      assert.deepEqual(composioScope("trial"), TRIAL_TOOLKITS)
      assert.equal(TRIAL_TOOLKITS.length, 25)
      process.env.COMPOSIO_TOOLKITS = "*"
      assert.deepEqual(composioScope("trial"), TRIAL_TOOLKITS)
      process.env.COMPOSIO_TOOLKITS = "gmail,github"
      assert.deepEqual(composioScope("trial"), ["gmail", "github"])
      process.env.COMPOSIO_TOOLKITS = "gmail,github,admin_toolkit"
      assert.deepEqual(composioScope("trial"), ["gmail", "github"])
      assert.equal(composioScope("operator"), null)
      // Free is always a list — the default safe set, never the open catalog.
      delete process.env.COMPOSIO_TOOLKITS
      assert.deepEqual(composioScope("free"), ["gmail", "googlecalendar", "googledrive", "notion"])
      process.env.COMPOSIO_FREE_TOOLKITS = "notion, bad slug!"
      assert.deepEqual(composioScope("free"), ["notion"])
      process.env.COMPOSIO_FREE_TOOLKITS = ""
      assert.deepEqual(composioScope("free"), [])
      assert.deepEqual(freeToolkits(), [])
    } finally {
      if (toolkits === undefined) delete process.env.COMPOSIO_TOOLKITS
      else process.env.COMPOSIO_TOOLKITS = toolkits
      if (free === undefined) delete process.env.COMPOSIO_FREE_TOOLKITS
      else process.env.COMPOSIO_FREE_TOOLKITS = free
    }
  })
})
