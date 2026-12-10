import * as assert from "remix/assert"
import { describe, it } from "remix/test"

import { uploadLimitBytes } from "../app/lib/upload-limits.ts"

describe("upload limits", () => {
  it("allows basic file uploads on Free and a larger upload on Trial", () => {
    assert.equal(uploadLimitBytes("free"), 1 * 1024 * 1024)
    assert.equal(uploadLimitBytes("trial"), 10 * 1024 * 1024)
  })
})
