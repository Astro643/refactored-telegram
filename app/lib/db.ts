import { createHmac, randomUUID } from "node:crypto"
import { Pool } from "pg"
import { and, inList, or, sql } from "remix/data-table"
import { createPostgresDatabase } from "remix/data-table/postgres"

import { discordConnections, discordLinkCodes, runs, signupAttempts } from "../data/tables.ts"
import { artifactLimitsForPlan, ArtifactQuotaError, type ArtifactKind, type ArtifactSource } from "./artifacts.ts"
import { planKind, TRIAL_DAYS } from "./tier.ts"
import { MAX_RUN_OUTPUT_BYTES, MAX_RUN_OUTPUT_FILES } from "./run-output.ts"

// Prisma Postgres' pooled connection (pooled.db.prisma.io) is PgBouncer in transaction mode, so session state
// such as prepared statements does not carry over between queries (pg only prepares when a query is named, and
// none are). The pooled plan limit is small on the Free tier (10 connections). One pool now serves data-table
// and Better Auth, so DB_POOL_MAX defaults to 6. Raise it on a bigger plan.
export const DB_POOL_MAX = Math.floor(Number(process.env.DB_POOL_MAX)) > 0 ? Math.floor(Number(process.env.DB_POOL_MAX)) : 6

export const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: DB_POOL_MAX, idleTimeoutMillis: 20_000 })
// An idle client that the server drops would otherwise surface as an unhandled 'error' event and kill the process.
pool.on("error", (error) => console.error("[db] idle client error:", error))

// data-table owns tables, CRUD and transactions; raw SQL stays for what the query builder does not express (now()
// arithmetic, ON CONFLICT, RETURNING on deletes, idempotent DDL). Migrations (db.migrate) are deliberately not
// used: the runner holds a session-level advisory lock, which PgBouncer's transaction pooling cannot keep on one
// backend, so initDb below stays idempotent DDL instead.
export const db = createPostgresDatabase(pool)

type SqlStatement = ReturnType<typeof sql>

// Rows from a raw statement. db.exec() hands back what the driver produced, so read `rows` defensively.
export async function select<T = Record<string, unknown>>(statement: SqlStatement | string): Promise<T[]> {
  const result = (await db.exec(statement as SqlStatement)) as { rows?: T[] }
  return result.rows ?? []
}

// Tiny helper for json columns: callers pass `unknown` (plans, run state), the column type wants a JSON value.
const asJson = (value: unknown) => value as never

const DDL = [
  `    CREATE TABLE IF NOT EXISTS runs (
      id text PRIMARY KEY,
      user_id text NOT NULL,
      kind text NOT NULL DEFAULT 'agent',
      prompt text NOT NULL,
      plan jsonb,
      state jsonb,
      status text NOT NULL DEFAULT 'processing',
      result jsonb,
      approval jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `,
  `CREATE INDEX IF NOT EXISTS runs_user_status ON runs (user_id, status)`,
  `    CREATE TABLE IF NOT EXISTS "user" (
      id text PRIMARY KEY,
      name text NOT NULL,
      email text NOT NULL UNIQUE,
      "emailVerified" boolean NOT NULL DEFAULT false,
      image text,
      plan text,
      "trialUsed" boolean NOT NULL DEFAULT false,
      "trialEndsAt" timestamptz,
      "onboardedAt" timestamptz,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    )
  `,
  // Added after launch: existing databases get the column here, new ones from the CREATE above.
  `ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "onboardedAt" timestamptz`,
  `    CREATE TABLE IF NOT EXISTS "session" (
      id text PRIMARY KEY,
      "expiresAt" timestamptz NOT NULL,
      token text NOT NULL UNIQUE,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      "ipAddress" text,
      "userAgent" text,
      "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
    )
  `,
  `    CREATE TABLE IF NOT EXISTS "account" (
      id text PRIMARY KEY,
      "accountId" text NOT NULL,
      "providerId" text NOT NULL,
      "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      "accessToken" text,
      "refreshToken" text,
      "idToken" text,
      "accessTokenExpiresAt" timestamptz,
      "refreshTokenExpiresAt" timestamptz,
      scope text,
      password text,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    )
  `,
  `    CREATE TABLE IF NOT EXISTS goal_kv (
      key text PRIMARY KEY,
      value jsonb NOT NULL,
      expires_at timestamptz,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `,
  `    CREATE TABLE IF NOT EXISTS "verification" (
      id text PRIMARY KEY,
      identifier text NOT NULL,
      value text NOT NULL,
      "expiresAt" timestamptz NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    )
  `,
  `    CREATE TABLE IF NOT EXISTS signup_attempts (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      ip text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `,
  `CREATE INDEX IF NOT EXISTS signup_attempts_ip_time ON signup_attempts (ip, created_at)`,
  `    CREATE TABLE IF NOT EXISTS discord_link_codes (
      code text PRIMARY KEY,
      guild_id text NOT NULL,
      discord_user_id text NOT NULL,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `,
  `    CREATE TABLE IF NOT EXISTS sandbox_usage (
      user_id text NOT NULL,
      day date NOT NULL DEFAULT current_date,
      seconds integer NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day)
    )
  `,
  `    CREATE TABLE IF NOT EXISTS discord_connections (
      user_id text PRIMARY KEY,
      guild_id text NOT NULL UNIQUE,
      guild_name text,
      linked_by text,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `,
  `    CREATE TABLE IF NOT EXISTS schedules (
      id text PRIMARY KEY,
      user_id text NOT NULL,
      prompt text NOT NULL,
      kind text NOT NULL,
      run_at text NOT NULL,
      weekday smallint,
      tz text NOT NULL DEFAULT 'UTC',
      next_run_at timestamptz NOT NULL,
      last_run_at timestamptz,
      enabled boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `,
  `CREATE INDEX IF NOT EXISTS schedules_due ON schedules (enabled, next_run_at)`,
  // Shared slot budgets for billed resources (Steel browser sessions), so every instance enforces
  // the same caps. Rows are leases: last_touch expires them lazily, busy protects a mid-command run.
  `    CREATE TABLE IF NOT EXISTS gate_holders (
      gate text NOT NULL,
      run_id text NOT NULL,
      user_id text NOT NULL,
      since timestamptz NOT NULL DEFAULT now(),
      last_touch timestamptz NOT NULL DEFAULT now(),
      busy boolean NOT NULL DEFAULT false,
      PRIMARY KEY (gate, run_id)
    )
  `,
  // Text files a person attached to a task. They wait here between the preview and the run, are copied into the run's
  // sandbox, and are deleted when the run finishes (or after two hours if it never starts).
  `    CREATE TABLE IF NOT EXISTS run_uploads (
      id text PRIMARY KEY,
      user_id text NOT NULL,
      name text NOT NULL,
      size integer NOT NULL,
      content text NOT NULL,
      run_id text,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `,
  `    CREATE INDEX IF NOT EXISTS run_uploads_user_idx ON run_uploads (user_id)`,
  `    CREATE TABLE IF NOT EXISTS run_outputs (
      id text PRIMARY KEY,
      run_id text NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      user_id text NOT NULL,
      name text NOT NULL,
      size integer NOT NULL,
      content text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (run_id, name)
    )
  `,
  `    CREATE INDEX IF NOT EXISTS run_outputs_run_idx ON run_outputs (run_id, user_id)`,
  `    CREATE TABLE IF NOT EXISTS artifacts (
      id text PRIMARY KEY,
      owner_user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      name text NOT NULL,
      kind text NOT NULL CHECK (kind IN ('app', 'document', 'file', 'image', 'link', 'presentation')),
      source text NOT NULL CHECK (source IN ('created', 'uploaded')),
      mime_type text,
      size integer NOT NULL DEFAULT 0,
      url text,
      content bytea,
      source_run_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK ((kind = 'link' AND url IS NOT NULL AND content IS NULL) OR
        (kind <> 'link' AND url IS NULL AND content IS NOT NULL))
    )
  `,
  `CREATE INDEX IF NOT EXISTS artifacts_owner_created_idx ON artifacts (owner_user_id, created_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS artifacts_run_source_idx ON artifacts (source_run_id, name) WHERE source_run_id IS NOT NULL`,
  `    CREATE TABLE IF NOT EXISTS artifact_shares (
      artifact_id text NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
      shared_with text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (artifact_id, shared_with)
    )
  `,
  `CREATE INDEX IF NOT EXISTS artifact_shares_recipient_idx ON artifact_shares (shared_with, created_at DESC)`,
  `    CREATE TABLE IF NOT EXISTS gate_served (
      gate text NOT NULL,
      user_id text NOT NULL,
      turn bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (gate, user_id)
    )
  `,
]

export async function initDb() {
  for (const statement of DDL) await db.exec(statement)
}

const SIGNUP_IP_LIMIT = 3

const ipKey = (ip: string) =>
  createHmac("sha256", process.env.BETTER_AUTH_SECRET ?? "dev-only-insecure-secret-do-not-use-in-prod")
    .update(ip)
    .digest("hex")

export async function signupIpAllowed(ip: string) {
  const rows = await select<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM signup_attempts
    WHERE ip = ${ipKey(ip)} AND created_at > now() - interval '24 hours'
  `)
  return (rows[0]?.n ?? 0) < SIGNUP_IP_LIMIT
}

export async function recordSignupIp(ip: string) {
  await db.create(signupAttempts, { ip: ipKey(ip) })
}

export async function getPlanInfo(id: string) {
  const rows = await select<{ plan: string | null; trialEndsAt: string | Date | null }>(
    sql`SELECT plan, "trialEndsAt" FROM "user" WHERE id = ${id}`,
  )
  return rows[0] ?? null
}

// Sets the user's plan. Claiming trial latches trialUsed and starts the 30-day
// clock; free clears the trial clock. Returns false when trial was already used.
export async function setUserPlan(userId: string, plan: "trial" | "free") {
  if (plan === "trial") {
    const rows = await select(sql`
      UPDATE "user"
      SET plan = 'trial', "trialUsed" = true, "trialEndsAt" = now() + make_interval(days => ${TRIAL_DAYS}), "updatedAt" = now()
      WHERE id = ${userId} AND "trialUsed" = false
      RETURNING id
    `)
    return rows.length > 0
  }
  await db.exec(sql`
    UPDATE "user" SET plan = 'free', "trialEndsAt" = NULL, "updatedAt" = now() WHERE id = ${userId}
  `)
  return true
}

// Hourly sweep: expired trials lose their plan and must choose again
// (trial stays grayed out via trialUsed).
export async function expireTrials() {
  await db.exec(sql`
    UPDATE "user" SET plan = NULL, "updatedAt" = now()
    WHERE plan = 'trial' AND "trialEndsAt" IS NOT NULL AND "trialEndsAt" < now()
  `)
}

/**
 * Deletes data that has outlived its purpose: expired sessions and verification rows, signup-limiter rows older than 24 hours, and finished runs older than 30 days (the retention the privacy policy states).
 * Runs that are still processing or awaiting approval are never touched.
 */
export async function purgeStale() {
  await db.exec(sql`DELETE FROM "session" WHERE "expiresAt" < now()`)
  await db.exec(sql`DELETE FROM "verification" WHERE "expiresAt" < now()`)
  await db.exec(sql`DELETE FROM signup_attempts WHERE created_at < now() - interval '24 hours'`)
  await db.exec(sql`DELETE FROM discord_link_codes WHERE expires_at < now()`)
  await db.exec(sql`DELETE FROM sandbox_usage WHERE day < current_date - 7`)
  // Gate leases orphaned by a crash are reaped by lazy expiry anyway; this bounds the tables.
  await db.exec(sql`DELETE FROM gate_holders WHERE last_touch < now() - interval '1 day'`)
  await db.exec(sql`DELETE FROM run_uploads WHERE created_at < now() - interval '2 hours'`)
  await db.exec(sql`
    DELETE FROM runs
    WHERE status NOT IN ('processing', 'awaiting_approval')
      AND updated_at < now() - interval '30 days'
  `)
}

export interface UploadRow {
  id: string
  name: string
  size: number
}

// At most this many files may wait for a person at once, so attaching cannot grow the table without bound.
export const MAX_PENDING_UPLOADS = 10

export async function countPendingUploads(userId: string): Promise<number> {
  const rows = await select<{ n: string }>(sql`SELECT count(*)::text AS n FROM run_uploads WHERE user_id = ${userId} AND run_id IS NULL`)
  return Number(rows[0]?.n ?? 0)
}

export async function saveUpload(id: string, userId: string, name: string, content: string) {
  await db.exec(sql`
    INSERT INTO run_uploads (id, user_id, name, size, content)
    VALUES (${id}, ${userId}, ${name}, ${Buffer.byteLength(content)}, ${content})
  `)
}

export async function deleteUpload(id: string, userId: string) {
  await db.exec(sql`DELETE FROM run_uploads WHERE id = ${id} AND user_id = ${userId} AND run_id IS NULL`)
}

// The person's own files that are still waiting for a run, by id. Anything else is silently left out.
export async function pendingUploads(userId: string, ids: string[]): Promise<UploadRow[]> {
  if (!ids.length) return []
  return select<UploadRow>(sql`
    SELECT id, name, size FROM run_uploads
    WHERE user_id = ${userId} AND run_id IS NULL AND id IN ${ids}
    ORDER BY created_at
  `)
}

export interface ArtifactItem {
  id: string
  name: string
  kind: ArtifactKind
  source: ArtifactSource
  mime_type: string | null
  size: number
  url: string | null
  owner_user_id: string
  owner_name: string
  created_at: Date
}

export async function listArtifacts(
  userId: string,
  filter: "all" | "created" | "uploaded" | "shared",
  search: string,
  ownLimit: number,
): Promise<ArtifactItem[]> {
  return select<ArtifactItem>(sql`
    WITH own_ranked AS (
      SELECT id, row_number() OVER (ORDER BY created_at DESC, id DESC) AS owner_rank
      FROM artifacts WHERE owner_user_id = ${userId}
    )
    SELECT a.id, a.name, a.kind, a.source, a.mime_type, a.size, a.url, a.owner_user_id,
      owner.name AS owner_name, a.created_at
    FROM artifacts a
    LEFT JOIN own_ranked ranked ON ranked.id = a.id
    LEFT JOIN artifact_shares share
      ON share.artifact_id = a.id AND share.shared_with = ${userId}
    JOIN "user" owner ON owner.id = a.owner_user_id
    WHERE ((a.owner_user_id = ${userId} AND ranked.owner_rank <= ${ownLimit}) OR share.shared_with = ${userId})
      AND (
        ${filter === "all"}
        OR (${filter === "created"} AND a.owner_user_id = ${userId} AND a.source = 'created')
        OR (${filter === "uploaded"} AND a.owner_user_id = ${userId} AND a.source = 'uploaded')
        OR (${filter === "shared"} AND share.shared_with = ${userId} AND a.owner_user_id <> ${userId})
      )
      AND (
        ${search} = ''
        OR position(lower(${search}) in lower(a.name)) > 0
        OR position(lower(${search}) in lower(COALESCE(a.url, ''))) > 0
      )
    ORDER BY a.created_at DESC
  `)
}

export interface ArtifactContent extends ArtifactItem {
  content: Buffer | null
}

export async function getArtifactForUser(id: string, userId: string, ownLimit: number): Promise<ArtifactContent | null> {
  const rows = await select<ArtifactContent>(sql`
    WITH own_ranked AS (
      SELECT id, row_number() OVER (ORDER BY created_at DESC, id DESC) AS owner_rank
      FROM artifacts WHERE owner_user_id = ${userId}
    )
    SELECT a.id, a.name, a.kind, a.source, a.mime_type, a.size, a.url, a.owner_user_id,
      owner.name AS owner_name, a.created_at, a.content
    FROM artifacts a
    LEFT JOIN own_ranked ranked ON ranked.id = a.id
    LEFT JOIN artifact_shares share
      ON share.artifact_id = a.id AND share.shared_with = ${userId}
    JOIN "user" owner ON owner.id = a.owner_user_id
    WHERE a.id = ${id}
      AND ((a.owner_user_id = ${userId} AND ranked.owner_rank <= ${ownLimit}) OR share.shared_with = ${userId})
  `)
  return rows[0] ?? null
}

export async function createArtifactRecord(input: {
  id: string
  userId: string
  name: string
  kind: ArtifactKind
  source: ArtifactSource
  mimeType: string | null
  url: string | null
  content: Buffer | null
  sourceRunId?: string
}, limits: { count: number; bytes: number }): Promise<ArtifactItem> {
  const size = input.content?.byteLength ?? 0
  return db.transaction(async (tx) => {
    const ownerRows = (await tx.exec(sql`SELECT id FROM "user" WHERE id = ${input.userId} FOR UPDATE`)) as {
      rows?: { id: string }[]
    }
    if (!ownerRows.rows?.length) throw new Error("Account not found.")
    let replacing = false
    if (input.sourceRunId !== undefined) {
      const existingRows = (await tx.exec(sql`
        SELECT id FROM artifacts
        WHERE owner_user_id = ${input.userId} AND source_run_id = ${input.sourceRunId} AND name = ${input.name}
      `)) as { rows?: { id: string }[] }
      replacing = Boolean(existingRows.rows?.length)
    }
    const usageRows = (await tx.exec(sql`
      SELECT count(*)::int AS count, COALESCE(sum(size), 0)::bigint AS bytes
      FROM artifacts
      WHERE owner_user_id = ${input.userId}
        AND NOT (${input.sourceRunId !== undefined} AND source_run_id = ${input.sourceRunId ?? ""} AND name = ${input.name})
    `)) as { rows?: { count: number; bytes: string | number }[] }
    const usage = usageRows.rows?.[0] ?? { count: 0, bytes: 0 }
    if (Number(usage.count) + (replacing ? 0 : 1) > limits.count) {
      throw new ArtifactQuotaError("Your artifact item limit is reached. Remove an item to add another.", 429)
    }
    if (Number(usage.bytes) + size > limits.bytes) {
      throw new ArtifactQuotaError("Your artifact storage limit is reached. Remove files to add more.", 413)
    }
    const saved = (await tx.exec(sql`
      INSERT INTO artifacts (id, owner_user_id, name, kind, source, mime_type, size, url, content, source_run_id)
      VALUES (${input.id}, ${input.userId}, ${input.name}, ${input.kind}, ${input.source},
        ${input.mimeType}, ${size}, ${input.url}, ${input.content}, ${input.sourceRunId ?? null})
      ON CONFLICT (source_run_id, name) WHERE source_run_id IS NOT NULL
      DO UPDATE SET kind = EXCLUDED.kind, mime_type = EXCLUDED.mime_type, size = EXCLUDED.size,
        content = EXCLUDED.content, updated_at = now()
      RETURNING id, name, kind, source, mime_type, size, url, owner_user_id,
        (SELECT name FROM "user" WHERE id = owner_user_id) AS owner_name, created_at
    `)) as { rows?: ArtifactItem[] }
    if (!saved.rows?.[0]) throw new Error("Could not save artifact.")
    return saved.rows[0]
  })
}

export async function deleteArtifactForOwner(id: string, userId: string): Promise<boolean> {
  const rows = await select<{ id: string }>(sql`
    DELETE FROM artifacts WHERE id = ${id} AND owner_user_id = ${userId} RETURNING id
  `)
  return rows.length > 0
}

export async function shareArtifactWithEmail(id: string, ownerId: string, email: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const artifactRows = (await tx.exec(sql`
      SELECT id FROM artifacts WHERE id = ${id} AND owner_user_id = ${ownerId} FOR UPDATE
    `)) as { rows?: { id: string }[] }
    if (!artifactRows.rows?.length) return false
    const recipientRows = (await tx.exec(sql`
      SELECT id FROM "user"
      WHERE lower(email) = ${email.toLowerCase()} AND "emailVerified" = true AND id <> ${ownerId}
    `)) as { rows?: { id: string }[] }
    const recipientId = recipientRows.rows?.[0]?.id
    if (!recipientId) return false
    await tx.exec(sql`
      INSERT INTO artifact_shares (artifact_id, shared_with)
      VALUES (${id}, ${recipientId}) ON CONFLICT DO NOTHING
    `)
    return true
  })
}

export async function unshareArtifactWithEmail(id: string, ownerId: string, email: string): Promise<boolean> {
  const rows = await select<{ artifact_id: string }>(sql`
    DELETE FROM artifact_shares share
    USING artifacts artifact, "user" recipient
    WHERE share.artifact_id = artifact.id AND share.shared_with = recipient.id
      AND artifact.id = ${id} AND artifact.owner_user_id = ${ownerId}
      AND lower(recipient.email) = ${email.toLowerCase()}
    RETURNING share.artifact_id
  `)
  return rows.length > 0
}

export async function listArtifactShares(id: string, ownerId: string) {
  return select<{ email: string; name: string; created_at: Date }>(sql`
    SELECT recipient.email, recipient.name, share.created_at
    FROM artifact_shares share
    JOIN artifacts artifact ON artifact.id = share.artifact_id
    JOIN "user" recipient ON recipient.id = share.shared_with
    WHERE artifact.id = ${id} AND artifact.owner_user_id = ${ownerId}
    ORDER BY share.created_at
  `)
}

export async function removeArtifactShare(id: string, userId: string): Promise<boolean> {
  const rows = await select<{ artifact_id: string }>(sql`
    DELETE FROM artifact_shares WHERE artifact_id = ${id} AND shared_with = ${userId}
    RETURNING artifact_id
  `)
  return rows.length > 0
}

// Hands a run its files: marks them as belonging to the run (so they are not offered to another one) and returns
// their contents. Owner-checked, so a plan edited to name someone else's id gets nothing.
export async function claimUploads(userId: string, runId: string, ids: string[]) {
  if (!ids.length) return []
  return select<{ id: string; name: string; content: string }>(sql`
    UPDATE run_uploads SET run_id = ${runId}
    WHERE user_id = ${userId} AND id IN ${ids} AND (run_id IS NULL OR run_id = ${runId})
    RETURNING id, name, content
  `)
}

export async function deleteUploadsForRun(runId: string) {
  await db.exec(sql`DELETE FROM run_uploads WHERE run_id = ${runId}`)
}

export interface RunOutput {
  id: string
  name: string
  size: number
}

export class RunOutputLimitError extends Error {}

export async function saveRunOutput(id: string, runId: string, userId: string, name: string, content: string) {
  const size = Buffer.byteLength(content)
  if (size > MAX_RUN_OUTPUT_BYTES) throw new RunOutputLimitError("Each output file must be 1 MB or smaller.")

  const output = await db.transaction(async (tx) => {
    const ownerRows = (await tx.exec(sql`
      SELECT id FROM runs WHERE id = ${runId} AND user_id = ${userId} FOR UPDATE
    `)) as { rows?: { id: string }[] }
    if (!ownerRows.rows?.length) throw new Error("Run not found.")

    const usageRows = (await tx.exec(sql`
      SELECT count(*) FILTER (WHERE name <> ${name})::int AS count,
        COALESCE(sum(size) FILTER (WHERE name <> ${name}), 0)::int AS bytes
      FROM run_outputs WHERE run_id = ${runId}
    `)) as { rows?: { count: number; bytes: number }[] }
    const usage = usageRows.rows?.[0]
    if ((usage?.count ?? 0) >= MAX_RUN_OUTPUT_FILES) {
      throw new RunOutputLimitError(`A run can export up to ${MAX_RUN_OUTPUT_FILES} files.`)
    }
    if ((usage?.bytes ?? 0) + size > MAX_RUN_OUTPUT_FILES * MAX_RUN_OUTPUT_BYTES) {
      throw new RunOutputLimitError("This run has reached its total output size limit.")
    }

    const saved = (await tx.exec(sql`
      INSERT INTO run_outputs (id, run_id, user_id, name, size, content)
      VALUES (${id}, ${runId}, ${userId}, ${name}, ${size}, ${content})
      ON CONFLICT (run_id, name) DO UPDATE
        SET size = EXCLUDED.size, content = EXCLUDED.content, created_at = now()
      RETURNING id, name, size
    `)) as { rows?: RunOutput[] }
    return saved.rows?.[0] ?? { id, name, size }
  })

  const users = await select<{ plan: string | null; trialEndsAt: Date | null }>(sql`
    SELECT plan, "trialEndsAt" FROM "user" WHERE id = ${userId}
  `)
  if (!users[0]) return { ...output, artifact_saved: false }
  const limits = artifactLimitsForPlan(planKind(users[0]) ?? "free")
  try {
    await createArtifactRecord(
      {
        id: randomUUID(),
        userId,
        name: output.name,
        kind: "file",
        source: "created",
        mimeType: "text/plain",
        url: null,
        content: Buffer.from(content),
        sourceRunId: runId,
      },
      limits,
    )
    return { ...output, artifact_saved: true }
  } catch (error) {
    if (!(error instanceof ArtifactQuotaError)) throw error
    return { ...output, artifact_saved: false, artifact_error: error.message }
  }
}

export async function listRunOutputs(runId: string, userId: string): Promise<RunOutput[]> {
  return select<RunOutput>(sql`
    SELECT id, name, size FROM run_outputs
    WHERE run_id = ${runId} AND user_id = ${userId}
    ORDER BY created_at
  `)
}

export async function getRunOutput(id: string, runId: string, userId: string) {
  const rows = await select<RunOutput & { content: string }>(sql`
    SELECT id, name, size, content FROM run_outputs
    WHERE id = ${id} AND run_id = ${runId} AND user_id = ${userId}
  `)
  return rows[0] ?? null
}

export interface RunRow {
  id: string
  user_id: string
  kind: string
  prompt: string
  plan: unknown
  state: unknown
  status: string
  result: unknown
  approval: unknown
  created_at?: Date
  updated_at?: Date
}

const ACTIVE_STATUSES = ["processing", "awaiting_approval"]

export async function createRun(id: string, userId: string, kind: string, prompt: string, plan: unknown) {
  await db.create(runs, { id, user_id: userId, kind, prompt, plan: asJson(plan ?? null) })
}

export async function getRun(id: string) {
  return ((await db.find(runs, id)) as unknown as RunRow | null) ?? null
}

// Selects the one column: the runner checks this between steps, so it must not drag run state along.
export async function getRunStatus(id: string) {
  const row = await db.query(runs).where({ id }).select({ status: runs.status }).first()
  return row?.status ?? null
}

export async function listResumableRuns() {
  return (await db.findMany(runs, { where: inList(runs.status, ACTIVE_STATUSES) })) as unknown as RunRow[]
}

export async function listRecentRunSessions(userId: string, limit = 50) {
  const rows = await select<{
    id: string
    prompt: string
    status: string
    kind: string
    created_at: Date | string
  }>(sql`
    SELECT id, prompt, status, kind, created_at
    FROM runs
    WHERE user_id = ${userId}
    ORDER BY created_at DESC
    LIMIT ${limit}
  `)
  return rows.map((row) => ({
    id: row.id,
    prompt: row.prompt,
    status: row.status,
    kind: row.kind,
    ts: new Date(row.created_at).getTime(),
  }))
}

// updateMany rather than update: update() throws when the row is gone, and a run purged mid-flight should not
// crash the runner.
export async function saveRunState(id: string, state: unknown) {
  await db.updateMany(runs, { state: asJson(state), updated_at: new Date() }, { where: { id } })
}

// A cancelled run stays cancelled: a late "completed", "failed" or "processing" write from the runner (it may be
// mid-step when the person cancels) must not undo the cancel. Only another "cancelled" is allowed through.
export async function setRunStatus(id: string, status: string, result?: unknown) {
  if (result === undefined) {
    await db.exec(sql`
      UPDATE runs SET status = ${status}, updated_at = now()
      WHERE id = ${id} AND (status <> 'cancelled' OR ${status} = 'cancelled')
    `)
  } else {
    await db.exec(sql`
      UPDATE runs SET status = ${status}, result = ${JSON.stringify(result)}::jsonb, updated_at = now()
      WHERE id = ${id} AND (status <> 'cancelled' OR ${status} = 'cancelled')
    `)
  }
}

export async function setRunApproval(id: string, approval: unknown) {
  await db.updateMany(runs, { approval: asJson(approval ?? null), updated_at: new Date() }, { where: { id } })
}

export async function requestRunCancel(id: string) {
  const result = await db.updateMany(
    runs,
    { status: "cancelled", updated_at: new Date() },
    { where: and({ id }, inList(runs.status, ACTIVE_STATUSES)) },
  )
  return result.affectedRows > 0
}

// Records the person's decision on the pending approval in one statement, and only if that exact approval is still
// waiting and undecided. Two quick clicks (approve, then reject) cannot both land and flip the decision.
export async function decideRunApproval(id: string, token: string, approved: boolean) {
  const rows = await select(sql`
    UPDATE runs
    SET approval = approval || jsonb_build_object('decision', ${approved ? "approved" : "rejected"}::text), updated_at = now()
    WHERE id = ${id}
      AND status = 'awaiting_approval'
      AND approval ->> 'token' = ${token}
      AND approval ->> 'decision' IS NULL
    RETURNING id
  `)
  return rows.length > 0
}

// Creates a run unless the person already started `limit` runs in the last 24 hours. The count and the insert
// happen under one per-person lock, so a burst of parallel requests cannot all pass the check.
export async function createRunWithinLimit(
  id: string,
  userId: string,
  kind: string,
  prompt: string,
  plan: unknown,
  limit: number,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.exec(sql`SELECT pg_advisory_xact_lock(hashtext(${"runs:" + userId}))`)
    const counted = (await tx.exec(sql`
      SELECT count(*)::int AS n FROM runs WHERE user_id = ${userId} AND created_at > now() - interval '24 hours'
    `)) as { rows?: { n: number }[] }
    if ((counted.rows?.[0]?.n ?? 0) >= limit) return false
    await tx.create(runs, { id, user_id: userId, kind, prompt, plan: asJson(plan ?? null) })
    return true
  })
}

// ---- Onboarding and personal data -----------------------------------------------------------------------------

// A failed lookup counts as "done": a database hiccup must never trap someone in the welcome guide.
export async function isOnboarded(userId: string): Promise<boolean> {
  try {
    const rows = await select<{ done: boolean }>(
      sql`SELECT ("onboardedAt" IS NOT NULL) AS done FROM "user" WHERE id = ${userId}`,
    )
    return rows.length === 0 ? true : rows[0].done
  } catch {
    return true
  }
}

export async function markOnboarded(userId: string) {
  await db.exec(sql`UPDATE "user" SET "onboardedAt" = COALESCE("onboardedAt", now()) WHERE id = ${userId}`)
}

export async function countRunsFor(userId: string): Promise<number> {
  const rows = await select<{ n: number }>(sql`SELECT count(*)::int AS n FROM runs WHERE user_id = ${userId}`)
  return rows[0]?.n ?? 0
}

export async function activeRunIdsFor(userId: string): Promise<string[]> {
  const rows = await select<{ id: string }>(
    sql`SELECT id FROM runs WHERE user_id = ${userId} AND status IN ('processing', 'awaiting_approval')`,
  )
  return rows.map((row) => row.id)
}

// Deletes the person's run history (prompts, plans, step logs and results). Runs that are still going are kept
// unless the caller has already cancelled them. Returns how many rows went.
export async function deleteFinishedRunsFor(userId: string): Promise<number> {
  const rows = await select<{ id: string }>(sql`
    DELETE FROM runs
    WHERE user_id = ${userId} AND status NOT IN ('processing', 'awaiting_approval')
    RETURNING id
  `)
  return rows.length
}

export interface PersonalExport {
  account: Record<string, unknown> | null
  discord: Record<string, unknown> | null
  schedules: Record<string, unknown>[]
  runs: Record<string, unknown>[]
  artifacts: Record<string, unknown>[]
  sharedArtifacts: Record<string, unknown>[]
}

// Everything stored about one person that they could reasonably ask for. Run state (the raw model conversation) is
// left out; the plan, steps and result are what the person saw.
export async function exportPersonalData(userId: string): Promise<PersonalExport> {
  const account = await select(sql`
    SELECT id, email, name, "emailVerified", plan, "trialUsed", "trialEndsAt", "onboardedAt", "createdAt"
    FROM "user" WHERE id = ${userId}
  `)
  const discord = await select(sql`
    SELECT guild_id, guild_name, linked_by, created_at FROM discord_connections WHERE user_id = ${userId}
  `)
  const schedules = await select(sql`
    SELECT id, prompt, kind, run_at, weekday, tz, next_run_at, last_run_at, created_at
    FROM schedules WHERE user_id = ${userId} ORDER BY created_at DESC
  `)
  const runRows = await select(sql`
    SELECT id, kind, status, prompt, plan, result, created_at, updated_at
    FROM runs WHERE user_id = ${userId} ORDER BY created_at DESC LIMIT 1000
  `)
  const artifacts = await select(sql`
    SELECT id, name, kind, source, mime_type, size, url, source_run_id,
      encode(content, 'base64') AS content_base64, created_at, updated_at
    FROM artifacts WHERE owner_user_id = ${userId} ORDER BY created_at DESC
  `)
  const sharedArtifacts = await select(sql`
    SELECT artifact.id, artifact.name, artifact.kind, artifact.source, artifact.mime_type,
      artifact.size, artifact.url, owner.name AS shared_by, share.created_at AS shared_at
    FROM artifact_shares share
    JOIN artifacts artifact ON artifact.id = share.artifact_id
    JOIN "user" owner ON owner.id = artifact.owner_user_id
    WHERE share.shared_with = ${userId} ORDER BY share.created_at DESC
  `)
  return { account: account[0] ?? null, discord: discord[0] ?? null, schedules, runs: runRows, artifacts, sharedArtifacts }
}

// Removes the account and everything keyed to it, in one transaction. Sessions and linked login accounts go with
// the user row (ON DELETE CASCADE). Anything still running must be cancelled first (see account-data.ts).
export async function deleteAccountData(userId: string, email: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.exec(sql`DELETE FROM runs WHERE user_id = ${userId}`)
    await tx.exec(sql`DELETE FROM discord_connections WHERE user_id = ${userId}`)
    await tx.exec(sql`DELETE FROM schedules WHERE user_id = ${userId}`)
    await tx.exec(sql`DELETE FROM sandbox_usage WHERE user_id = ${userId}`)
    await tx.exec(sql`DELETE FROM run_uploads WHERE user_id = ${userId}`)
    await tx.exec(sql`DELETE FROM artifact_shares WHERE shared_with = ${userId}`)
    await tx.exec(sql`DELETE FROM artifacts WHERE owner_user_id = ${userId}`)
    // Email-verification and password-reset tokens: keyed by the address or carrying the user id.
    await tx.exec(sql`DELETE FROM verification WHERE identifier = ${email} OR value = ${userId}`)
    await tx.exec(sql`DELETE FROM "user" WHERE id = ${userId}`)
  })
}

// ---- Discord server linking -------------------------------------------------------------------------------

// The id runs started with the operator's bearer API key are stored under.
export const OPERATOR_USER_ID = "agent-api"

export interface DiscordConnection {
  user_id: string
  guild_id: string
  guild_name: string | null
}

export async function deleteLinkCodesFor(guildId: string, discordUserId: string) {
  await db.deleteMany(discordLinkCodes, { where: { guild_id: guildId, discord_user_id: discordUserId } })
}

// Returns false when the code already exists, so the caller can draw another one.
export async function insertLinkCode(code: string, guildId: string, discordUserId: string, ttlMinutes: number) {
  const rows = await select(sql`
    INSERT INTO discord_link_codes (code, guild_id, discord_user_id, expires_at)
    VALUES (${code}, ${guildId}, ${discordUserId}, now() + make_interval(mins => ${ttlMinutes}))
    ON CONFLICT (code) DO NOTHING
    RETURNING code
  `)
  return rows.length > 0
}

export async function peekLinkCode(code: string) {
  const rows = await select<{ guild_id: string; discord_user_id: string }>(sql`
    SELECT guild_id, discord_user_id FROM discord_link_codes WHERE code = ${code} AND expires_at > now()
  `)
  return rows[0] ?? null
}

// Single use: the row is deleted as it is read, so two requests can never both redeem one code.
export async function consumeLinkCode(code: string) {
  const rows = await select<{ guild_id: string; discord_user_id: string }>(sql`
    DELETE FROM discord_link_codes WHERE code = ${code} AND expires_at > now() RETURNING guild_id, discord_user_id
  `)
  return rows[0] ?? null
}

// One server per account, one account per server. Linking a server that another account held moves it: running
// /link there needs Manage Server, which is the proof of ownership. The delete and the insert are one transaction,
// so a failed insert can no longer leave an account with its old link gone and no new one.
export async function saveDiscordConnection(userId: string, guildId: string, guildName: string, linkedBy: string) {
  await db.transaction(async (tx) => {
    await tx.deleteMany(discordConnections, { where: or({ guild_id: guildId }, { user_id: userId }) })
    await tx.create(discordConnections, { user_id: userId, guild_id: guildId, guild_name: guildName, linked_by: linkedBy })
  })
}

export async function getDiscordConnection(userId: string): Promise<DiscordConnection | null> {
  const row = await db.findOne(discordConnections, { where: { user_id: userId } })
  return row ? { user_id: row.user_id, guild_id: row.guild_id, guild_name: row.guild_name } : null
}

export async function deleteDiscordConnection(userId: string) {
  await db.deleteMany(discordConnections, { where: { user_id: userId } })
}

// The server a user's runs may act on: the one they linked, or the operator's own for the bearer API key.
export async function discordLinkFor(userId: string): Promise<{ guild_id: string; guild_name: string | null } | null> {
  if (userId === OPERATOR_USER_ID) {
    const guildId = process.env.DISCORD_GUILD_ID
    return guildId ? { guild_id: guildId, guild_name: null } : null
  }
  return getDiscordConnection(userId)
}

// ---- Scheduled runs -----------------------------------------------------------------------------------------

export interface ScheduleRow {
  id: string;
  user_id: string;
  prompt: string;
  kind: string;
  run_at: string;
  weekday: number | null;
  tz: string;
  next_run_at: string | Date;
  last_run_at: string | Date | null;
  enabled: boolean;
  created_at: string | Date;
}

export async function createSchedule(
  id: string,
  userId: string,
  prompt: string,
  spec: { kind: string; runAt: string; weekday?: number },
  tz: string,
  nextRunAt: Date,
) {
  await db.exec(sql`
    INSERT INTO schedules (id, user_id, prompt, kind, run_at, weekday, tz, next_run_at)
    VALUES (${id}, ${userId}, ${prompt}, ${spec.kind}, ${spec.runAt}, ${spec.weekday ?? null}, ${tz}, ${nextRunAt.toISOString()})
  `)
}

export async function listSchedulesFor(userId: string): Promise<ScheduleRow[]> {
  return select(sql`
    SELECT id, user_id, prompt, kind, run_at, weekday, tz, next_run_at, last_run_at, enabled, created_at
    FROM schedules WHERE user_id = ${userId} AND enabled ORDER BY next_run_at LIMIT 50
  `) as Promise<ScheduleRow[]>
}

export async function countSchedulesFor(userId: string): Promise<number> {
  const rows = await select<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM schedules WHERE user_id = ${userId} AND enabled`,
  )
  return rows[0]?.n ?? 0
}

export async function deleteSchedule(id: string, userId: string) {
  await db.exec(sql`DELETE FROM schedules WHERE id = ${id} AND user_id = ${userId}`)
}

// Schedules whose fire time has arrived. The caller claims each row before running it.
export async function dueSchedules(limit = 20): Promise<ScheduleRow[]> {
  return select(sql`
    SELECT id, user_id, prompt, kind, run_at, weekday, tz, next_run_at, last_run_at, enabled, created_at
    FROM schedules WHERE enabled AND next_run_at <= now() ORDER BY next_run_at LIMIT ${limit}
  `) as Promise<ScheduleRow[]>
}

// Atomic claim: only the first sweeper to move next_run_at forward gets the row back,
// so two app instances can never fire the same schedule twice.
export async function claimSchedule(id: string, expectedNextRunAt: string | Date, newNextRunAt: Date) {
  const rows = await select(sql`
    UPDATE schedules
    SET next_run_at = ${newNextRunAt.toISOString()}, last_run_at = now()
    WHERE id = ${id} AND enabled AND next_run_at = ${expectedNextRunAt}
    RETURNING id
  `)
  return rows.length > 0
}

// ---- Shared-sandbox usage (per person, per day) ----------------------------------------------------------------

export async function sandboxSecondsToday(userId: string) {
  const rows = await select<{ seconds: number }>(
    sql`SELECT seconds FROM sandbox_usage WHERE user_id = ${userId} AND day = current_date`,
  )
  return rows[0]?.seconds ?? 0
}

export async function addSandboxSeconds(userId: string, seconds: number) {
  await db.exec(sql`
    INSERT INTO sandbox_usage (user_id, day, seconds) VALUES (${userId}, current_date, ${Math.max(0, Math.floor(seconds))})
    ON CONFLICT (user_id, day) DO UPDATE SET seconds = sandbox_usage.seconds + EXCLUDED.seconds
  `)
}

