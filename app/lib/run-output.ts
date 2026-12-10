export const MAX_RUN_OUTPUT_FILES = 5
export const MAX_RUN_OUTPUT_BYTES = 1024 * 1024

export function safeUploadName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? ""
  const clean = base.replace(/[^\w.\- ]+/g, "_").replace(/^\.+/, "").trim().slice(0, 100)
  return clean || "file.txt"
}

export class RunOutputInputError extends Error {
  readonly status: 400 | 413 | 415

  constructor(message: string, status: 400 | 413 | 415) {
    super(message)
    this.status = status
  }
}

export function parseRunOutput(nameValue: unknown, contentValue: unknown) {
  const rawName = typeof nameValue === "string" ? nameValue : ""
  const name = safeUploadName(rawName)
  if (!rawName || (name === "file.txt" && rawName !== "file.txt")) {
    throw new RunOutputInputError("Choose a valid output filename.", 400)
  }

  const encoded = typeof contentValue === "string" ? contentValue : ""
  if (!encoded || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new RunOutputInputError("Output must be a non-empty UTF-8 text file.", 400)
  }
  const bytes = Buffer.from(encoded, "base64")
  if (bytes.toString("base64") !== encoded || bytes.byteLength > MAX_RUN_OUTPUT_BYTES) {
    throw new RunOutputInputError("Each output file must be 1 MB or smaller.", 413)
  }

  let content: string
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    throw new RunOutputInputError("Output files must be valid UTF-8 text.", 415)
  }
  if (!content || content.includes("\0")) {
    throw new RunOutputInputError("Output files must be non-empty text, not binary.", 415)
  }
  return { name, content, size: bytes.byteLength }
}
