import * as assert from "remix/assert"
import { describe, it } from "remix/test"

import {
  artifactKindFromFile,
  artifactLimitsForPlan,
  normalizeArtifactUrl,
  parseArtifactInput,
} from "../app/lib/artifacts.ts"

describe("artifacts", () => {
  it("limits Free storage while allowing the larger Trial library", () => {
    assert.deepEqual(artifactLimitsForPlan("free"), { count: 5, bytes: 5 * 1024 * 1024 })
    assert.deepEqual(artifactLimitsForPlan("trial"), { count: 250, bytes: 50 * 1024 * 1024 })
  })

  it("accepts only safe web links", () => {
    assert.equal(normalizeArtifactUrl("https://example.com/report"), "https://example.com/report")
    assert.throws(() => normalizeArtifactUrl("javascript:alert(1)"))
    assert.throws(() => normalizeArtifactUrl("https://user:secret@example.com"))
  })

  it("parses named text artifacts and rejects extra fields or empty content", () => {
    assert.deepEqual(parseArtifactInput({ kind: "document", name: "research.md", content: "# Research" }), {
      kind: "document",
      name: "research.md",
      content: "# Research",
      mimeType: "text/markdown",
    })
    assert.throws(() => parseArtifactInput({ kind: "document", name: "note.md", content: " " }))
    assert.throws(() => parseArtifactInput({ kind: "link", name: "report", url: "https://example.com", extra: true }))
  })

  it("classifies common uploaded artifact formats", () => {
    assert.equal(artifactKindFromFile("image/png", "diagram.png"), "image")
    assert.equal(artifactKindFromFile("", "slides.pptx"), "presentation")
    assert.equal(artifactKindFromFile("application/pdf", "report.pdf"), "document")
    assert.equal(artifactKindFromFile("application/octet-stream", "archive.zip"), "file")
  })
})
