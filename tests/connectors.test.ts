import * as assert from "remix/assert"
import { describe, it } from "remix/test"

import { COMMON_CONNECTORS, pickConnectors } from "../app/lib/connectors.ts"
import { TRIAL_TOOLKITS } from "../app/lib/composio-config.ts"

describe("pickConnectors", () => {
  it("shows common apps first in curated order with their state", () => {
    const rows = pickConnectors({ catalog: null, scope: null, connected: new Set(["gmail"]) })
    assert.equal(rows.length, COMMON_CONNECTORS.length)
    assert.equal(rows[0]?.slug, "gmail")
    assert.equal(rows[0]?.common, true)
    assert.equal(rows[0]?.connected, true)
    assert.equal(rows[1]?.connected, false)
    assert.ok(rows.every((row) => row.available))
  })

  it("drops common apps Composio does not carry and sorts the rest alphabetically", () => {
    const catalog = [
      { slug: "zoom", name: "Zoom" },
      { slug: "beta_app", name: "Beta App" },
      { slug: "alpha_app", name: "Alpha App" },
    ]
    const rows = pickConnectors({ catalog, scope: null, connected: new Set() })
    assert.ok(!rows.some((row) => row.slug === "gmail"))
    assert.deepEqual(rows.map((row) => row.slug), ["zoom", "alpha_app", "beta_app"])
    assert.equal(rows[0]?.common, true)
    assert.equal(rows[1]?.common, false)
  })

  it("marks apps outside a fixed plan list as unavailable", () => {
    const rows = pickConnectors({
      catalog: [...COMMON_CONNECTORS, { slug: "zendesk", name: "Zendesk" }],
      scope: ["gmail", "notion"],
      connected: new Set(),
    })
    assert.deepEqual(rows.filter((row) => row.available).map((row) => row.slug), ["gmail", "notion"])
    assert.equal(rows.at(-1)?.slug, "zendesk")
    assert.equal(rows.at(-1)?.available, false)
  })

  it("has no duplicate slugs", () => {
    assert.equal(new Set(COMMON_CONNECTORS.map((app) => app.slug)).size, COMMON_CONNECTORS.length)
  })

  it("matches the Trial connector allowlist exactly", () => {
    assert.deepEqual(COMMON_CONNECTORS.map((app) => app.slug), TRIAL_TOOLKITS)
  })
})
