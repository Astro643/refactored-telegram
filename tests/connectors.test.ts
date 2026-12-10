import * as assert from "remix/assert"
import { describe, it } from "remix/test"

import { COMMON_CONNECTORS, CONNECTORS_SHOWN, pickConnectors } from "../app/lib/connectors.ts"

describe("pickConnectors", () => {
  it("shows twenty of the common apps with their state", () => {
    const rows = pickConnectors({ catalog: null, scope: null, connected: new Set(["gmail"]) })
    assert.equal(rows.length, CONNECTORS_SHOWN)
    assert.equal(rows[0]?.slug, "gmail")
    assert.equal(rows[0]?.connected, true)
    assert.equal(rows[1]?.connected, false)
    assert.ok(rows.every((row) => row.available))
  })

  it("fills the gap when Composio does not carry a slug", () => {
    const catalog = new Set(COMMON_CONNECTORS.map((app) => app.slug).filter((slug) => slug !== "gmail"))
    const rows = pickConnectors({ catalog, scope: null, connected: new Set() })
    assert.equal(rows.length, CONNECTORS_SHOWN)
    assert.ok(!rows.some((row) => row.slug === "gmail"))
  })

  it("marks apps outside a fixed plan list as unavailable", () => {
    const rows = pickConnectors({ catalog: null, scope: ["gmail", "notion"], connected: new Set() })
    assert.deepEqual(rows.filter((row) => row.available).map((row) => row.slug), ["gmail", "notion"])
    assert.equal(rows.length, CONNECTORS_SHOWN)
  })

  it("has no duplicate slugs", () => {
    assert.equal(new Set(COMMON_CONNECTORS.map((app) => app.slug)).size, COMMON_CONNECTORS.length)
  })
})
