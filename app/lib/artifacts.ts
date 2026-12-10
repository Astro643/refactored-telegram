import { safeUploadName } from "./run-output.ts"

export type ArtifactKind = "app" | "document" | "file" | "image" | "link" | "presentation"
export type ArtifactSource = "created" | "uploaded"

export const MAX_ARTIFACT_TEXT_BYTES = 1024 * 1024
export const MAX_ARTIFACTS_PER_USER = { free: 5, trial: 250 } as const
export const MAX_ARTIFACT_STORAGE_BYTES = { free: 5 * 1024 * 1024, trial: 50 * 1024 * 1024 } as const

export class ArtifactQuotaError extends Error {
  readonly status: 413 | 429

  constructor(message: string, status: 413 | 429) {
    super(message)
    this.status = status
  }
}

export function artifactLimitsForPlan(plan: "free" | "trial") {
  return {
    count: MAX_ARTIFACTS_PER_USER[plan],
    bytes: MAX_ARTIFACT_STORAGE_BYTES[plan],
  }
}

export interface NewArtifactInput {
  kind: "app" | "document" | "file" | "link"
  name: string
  content?: string
  mimeType?: string
  url?: string
}

export class ArtifactInputError extends Error {
  readonly status: 400 | 413

  constructor(message: string, status: 400 | 413 = 400) {
    super(message)
    this.status = status
  }
}

function artifactName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 160) {
    throw new ArtifactInputError("Enter an artifact name up to 160 characters.")
  }
  const name = safeUploadName(value)
  if (name === "file.txt" && value.trim() !== "file.txt") {
    throw new ArtifactInputError("Enter a valid artifact name.")
  }
  return name
}

export function normalizeArtifactUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) {
    throw new ArtifactInputError("Enter a valid HTTP or HTTPS link.")
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ArtifactInputError("Enter a valid HTTP or HTTPS link.")
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new ArtifactInputError("Links must use HTTP or HTTPS and cannot include credentials.")
  }
  return url.toString()
}

export function normalizeArtifactMimeType(value: unknown): string {
  if (typeof value !== "string" || value.length > 120) return "application/octet-stream"
  const mimeType = value.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mimeType)
    ? mimeType
    : "application/octet-stream"
}

export function artifactKindFromFile(mimeType: string, name: string): ArtifactKind {
  const mime = normalizeArtifactMimeType(mimeType)
  const ext = name.split(".").pop()?.toLowerCase() ?? ""
  if (mime.startsWith("image/")) return "image"
  if (
    mime.includes("presentation") ||
    ["ppt", "pptx", "key"].includes(ext)
  ) {
    return "presentation"
  }
  if (
    mime === "application/pdf" ||
    mime.includes("wordprocessingml") ||
    ["doc", "docx", "odt", "rtf", "pdf"].includes(ext)
  ) {
    return "document"
  }
  if (mime === "text/html" || ext === "html" || ext === "htm") return "app"
  return "file"
}

export function parseArtifactInput(value: unknown): NewArtifactInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ArtifactInputError("Invalid artifact request.")
  }
  const body = value as Record<string, unknown>
  const kind = body.kind
  const name = artifactName(body.name)

  if (kind === "link") {
    if (Object.keys(body).some((key) => !["kind", "name", "url"].includes(key))) {
      throw new ArtifactInputError("A link needs only its name and URL.")
    }
    return { kind, name, url: normalizeArtifactUrl(body.url) }
  }

  if (kind !== "app" && kind !== "document" && kind !== "file") {
    throw new ArtifactInputError("Choose a supported artifact type.")
  }
  if (Object.keys(body).some((key) => !["kind", "name", "content", "mimeType"].includes(key))) {
    throw new ArtifactInputError("Only artifact content and its name are needed.")
  }
  if (typeof body.content !== "string" || !body.content.trim() || body.content.includes("\0")) {
    throw new ArtifactInputError("Artifact content must be non-empty text.")
  }
  if (Buffer.byteLength(body.content) > MAX_ARTIFACT_TEXT_BYTES) {
    throw new ArtifactInputError("Text artifacts must be 1 MB or smaller.", 413)
  }
  const mimeType = normalizeArtifactMimeType(
    body.mimeType ?? (kind === "document" ? "text/markdown" : kind === "app" ? "text/html" : "text/plain"),
  )
  return { kind, name, content: body.content, mimeType }
}
