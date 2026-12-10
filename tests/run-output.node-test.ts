import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { MAX_RUN_OUTPUT_BYTES, parseRunOutput, RunOutputInputError } from "../app/lib/run-output.ts"

const encode = (value: string | Buffer) => Buffer.from(value).toString("base64")

describe("parseRunOutput", () => {
  it("accepts UTF-8 text and reduces paths to a safe filename", () => {
    assert.deepEqual(parseRunOutput("../reports/summary.csv", encode("name,total\nA,2\n")), {
      name: "summary.csv",
      content: "name,total\nA,2\n",
      size: 15,
    })
  })

  it("rejects malformed, empty, binary, and oversized output", () => {
    assert.throws(() => parseRunOutput("report.txt", ""), RunOutputInputError)
    assert.throws(() => parseRunOutput("report.txt", "not-base64"), RunOutputInputError)
    assert.throws(() => parseRunOutput("report.txt", encode(Buffer.from([0xff, 0x00]))), /valid UTF-8/)
    assert.throws(
      () => parseRunOutput("report.txt", encode("x".repeat(MAX_RUN_OUTPUT_BYTES + 1))),
      /1 MB or smaller/,
    )
  })

  it("rejects binary content and unusable names", () => {
    assert.throws(() => parseRunOutput("report.txt", encode("a\0b")), /not binary/)
    assert.throws(() => parseRunOutput("...", encode("content")), /filename/)
  })
})
