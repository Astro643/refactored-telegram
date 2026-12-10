# Controller — unified Remix app

Single Remix 3.3.0 app: marketing site + Console overlay + agent backend
(native Remix Request/Response routes under `app/actions/`).

## Commands

- `npm run dev` — dev server on :5173 (NODE_ENV=development)
- `npm start` — production server (`PORT` env, default 5173)
- `npm run typecheck` — `tsc --noEmit`

## Architecture

- Routes/actions: `app/routes.ts` + `app/actions/controller.tsx` (pages/forms)
  and `app/actions/server.tsx` (JSON API for the Console + bot, under `/api/controller/agent/*`,
  plus `/api/public/status`, and `/api/controller/chat` for Console chat).
- Pages: `app/pages/*`; client entries: `app/ui/*` (`console.tsx` overlay).
  Remix 3.3 navigation events (`rmx:navigation`, `event.finished`): `submit-button.tsx` shows pending UI on every form's
  submit button, and `nav-progress.tsx` (mounted in `Layout`) shows a top progress bar for any link, form or Back/Forward
  navigation. Both degrade to plain buttons/no bar without scripts.
  Frames (`<Frame>`, Remix 3.3): the footer's system status is a lazy, named frame (`/frames/status`, memoized 60s because
  each DB probe is billed). `doc-spy.tsx` keeps
  the docs `#section` in the URL with `updateUrl()`. `app/actions/public/entry.ts` passes `run()` a `resolveFrame` built on
  `defaultResolveFrame`: Back/Forward to public pages reads the HTTP cache (`force-cache`, which is what lets Safari restore
  the scroll position) and page navigations cross-fade with a view transition. Only the pages in `PUBLIC_PAGES` may be
  replayed from cache; anything that depends on the signed-in user must not be added there.
  Console opens via `[data-open-console]` links or ⌘K;
  There is no dashboard page: `CONSOLE_PATH` (`/?console=1`, `ui/paths.ts`) is the home page with the Console
  opened over it, and the `home` action requires a session, plan, verified email and finished onboarding for it.
- Auth: Better Auth (`app/lib/auth.ts`) — email+password, Postgres via the shared `pg`
  Pool (`pool` in `app/lib/db.ts`), `dash()` infra plugin for analytics. Email verification is sent after
  plan selection (Maileroo, `app/lib/mail.ts`) and enforced on the Console address + API.
  `MAILEROO_API_KEY`/`MAILEROO_FROM` are required: `server.ts` calls `assertMailConfigured()` and crashes at startup without them; `/forgot` + `/reset-password`
  handle password resets via emailed links. Signup is rate-limited to 3 accounts per network per 24 hours
  (`signup_attempts`; only an HMAC of the IP is stored, purged after 24 hours). Login attempts and password resets
  are also rate-limited by IP and email.
  Login/signup/plan/verify/forgot are native form
  posts parsed with `remix/data-schema/experimental/form` (`app/lib/forms.ts`, the only file that touches that
  experimental export; failures restore the typed email but never a password); handler mounted at `/api/auth/*` in `server.ts`.
- Tiers (`app/lib/tier.ts`): trial = full access for 30 days (`trialEndsAt`,
  latched `trialUsed` — once per account), free = core toolsets incl.
  `sandbox_exec` (30s cap, egress limited to registries/code hosts via
  `FREE_BOX_ALLOWED_DOMAINS` + built-ins), but no `sandbox_browse` (checked at preview and again before each tool runs in
  `runner.ts`), `FREE_RUNS_PER_DAY` cap (default 10). `/plan` allows
  switching anytime; `expireTrials()` (hourly, in `purge`) nulls expired trial
  plans so users re-choose — trial shows grayed out after use.
- Console tool controls and attachments (`ui/console.tsx`): Free exposes Web search and Code
  (`sandbox_exec`, limited to 30 seconds and restricted egress); Trial also exposes Browser,
  Deep research and Subagents. Both plans can attach up to five text files per task, 1 MB each
  on Free and 10 MB on Trial. Uploads are stored in `run_uploads` until claimed, copied into the
  run sandbox before its first step, and removed at run completion or after two hours; Free
  sandboxes retain restricted egress.
- Scheduled Cowork runs: typing a cadence ("every day at 9am: …", "every friday at 5pm …") in
  preview creates a `schedules` row instead of a plan (`app/lib/schedules.ts` parses it
  deterministically — never the model). `sweepSchedules()` (`app/lib/scheduler.ts`) runs every
  minute from `server.ts`, claims each due row atomically (`claimSchedule` — first sweeper wins,
  safe on multiple instances), rebuilds a fresh plan through the normal pipeline, and starts the
  run inside the daily cap. Max 20 per user; bearer-key actor cannot schedule. `schedules` is in
  `deleteAccountData`/`exportPersonalData`.
- Subagents: chosen by the MODEL, never the runner. On full-access plans (Trial/operator) the
  turn prompt advertises a `{"type":"delegate","instruction":string}` turn (`DELEGATE_NOTE` in
  `agent.ts`): the model writes a self-contained research brief and the runner hands it to a nested
  helper loop (`app/lib/subagent.ts` `subagentDelegateBrief` + `runSubagentJob` in runner.ts) that
  returns one summary as the step's result. Full-access + per-run (`SUBAGENT_MAX_PER_RUN`=2) and
  per-day (`TRIAL_SUBAGENTS_PER_DAY`=20) caps are enforced runner-side; quota/plan failures refuse
  in-band and the parent continues. Helpers get `HELPER_TOOLS` = `PARALLEL_SAFE_TOOLS` +
  `sandbox_exec` + `sandbox_browse` (reads/inspection only — writes, sends, deletes,
  `http_request`, `composio_execute` stay parent-only, so no approval can ever be needed inside);
  depth 1 — a helper that emits `delegate` is refused in-band. Free plans never see the note, and
  the runner refuses `delegate` turns on them anyway. Consecutive read-only plan steps and
  `{"type":"tools"}` bursts always run as parallel batches (`MAX_PARALLEL_CALLS`=4) — the runner
  never auto-delegates.
- Agent pipeline (in-process, durable via Postgres): `app/lib/runner.ts`
  executes agent runs (multi-turn tool loop from `app/lib/agent.ts` +
  `app/lib/agent-tools.ts`, max 12 steps). Runs live in the `runs` table;
  state/steps/pending approvals persist in `state`/`approval` jsonb, so
  `resumeRuns()` at boot continues interrupted work. Consecutive
  read-only research calls (plan steps and `"tools"` turn bursts) auto-batch up to
  `MAX_PARALLEL_CALLS`=4; anything that can change state runs sequentially through the
  approval path.
  Every `final` answer is checked by the critic (`critiqueRun` in `verify.ts`) — clean runs
  included, because the `unclear` verdict exists precisely for runs that guessed at an
  ambiguous request instead of asking. Verdicts: `pass` finishes as-is, `gap` retries with
  the missing items, `unclear` finishes with the critic's clarifying question; critic failure
  fails open (bounded retries).
  Turn calls resample up to `TURN_PARSE_ATTEMPTS` (3) times when the model
  returns unparseable JSON before the run fails (`generateAgentTurn` in
  `agent.ts`); transport errors are not retried. The tool guide
  (`agentToolGuide({ plan })` in `agent-tools.ts`) is built per plan: Free runs
  never see `PREMIUM_TOOLS` (`sandbox_browse`, `sandbox_research`) in the prompt
  at all — preview/runner checks remain the enforcement layer underneath.
  `sandbox_web_search` is a paid API only — no scraping, no fallback: Trial/operator queries go to
  Exa (`EXA_API_KEY`, type auto) and Free queries to Parallel (`PARALLEL_API_KEY`, mode fast), each
  plan falling back to the other's key when its own is unset; with neither key the tool reports
  itself unconfigured.
  `sandbox_research` (Trial/operator only, in `PREMIUM_TOOLS`) is Parallel's Task API deep research
  on the same `PARALLEL_API_KEY`: one objective in, a cited markdown report out (processor tier via
  `PARALLEL_TASK_PROCESSOR`, default `base`; the result call blocks up to 240s). It is deliberately
  NOT in `PARALLEL_SAFE_TOOLS`/`HELPER_TOOLS`, so helpers never spawn multi-minute paid calls.
  Run memory (todos/scratchpad) is derived server-side in
  `app/lib/run-memory.ts`, not by the model. Destructive Discord tools and every
  `http_request` pause for approval (`awaiting_approval`, the pending approval and its token live in the `approval` jsonb).
- Live progress (streaming): the runner publishes what a run is doing (`thinking`, `step_start`, `step_end`, `approval`,
  `resumed`, `done`) to an in-process feed (`app/lib/run-events.ts`, no database); `GET /api/controller/agent/stream/:id`
  (`streamRun` in `actions/server.tsx`) forwards it as Server-Sent Events: an immediate `snapshot` read from the run row,
  then live events, a heartbeat every 15s (proxies drop silent connections) and a 10-minute cap after which the browser
  reconnects. It is only a faster way to hear about changes; the status endpoint stays the source of truth. `done` is sent
  AFTER the result row is written, and the Console then fetches the formatted result from the status endpoint. Raw tool
  output never goes down the stream (a failed step carries a 160-character reason). Console (`ui/console.tsx`, `watch()`)
  opens one `EventSource` per unfinished request, shows the current step under it, and drops to its old polling whenever a
  stream cannot connect (retry every 5s); with a healthy stream it polls only every 30s as a safety net. Limits: 6 open
  streams per person. Like the approval wake-ups and the Steel gate, the feed lives in this process's memory, so a run on
  another instance or a restart simply produces no live events and polling covers it (keep running a single instance).
  Events and the SSE framing are covered in `tests/run-events.test.ts`.
- Connected apps (Composio): `composio_search_tools` + `composio_execute` (agent-tools.ts) let a run read and act in the
  person's own Gmail, GitHub, Calendar, Slack, Notion... The operator key has no person and gets none. Plan scope comes
  from `composioScope(actor)` in `lib/composio-config.ts` (no SDK): `null` = the whole Composio catalog, a slug list =
  only those apps. Trial is limited to the curated 25 connectors; `COMPOSIO_TOOLKITS` may narrow but cannot expand that
  list. Free is always `COMPOSIO_FREE_TOOLKITS` (default gmail,googlecalendar,googledrive,notion — never open). `lib/composio.ts`
  (the SDK, loaded on demand) enforces the scope on every call: `listConnections`/`connectedToolkits` take an optional
  slug filter, `startConnection` validates against the scope (catalog lookup when open), `searchTools`/`executeTool` take
  the actor and reject out-of-scope toolkits, `appStatus` returns connection rows for open plans and per-app rows for
  scoped ones. `lib/composio-config.ts` is separate from `lib/composio.ts` so importing it never loads the SDK.
  Rules to keep true: the model never chooses whose account is used (always the run owner's ACTIVE connection, looked up
  server-side, passed as `connectedAccountId`); a tool's app is Composio's own record of the slug, checked against the
  plan's scope, not the slug's spelling; arguments are capped at 8000 characters; output is clipped to 6000.
  Approval (`tool-rules.ts`): every `composio_execute` asks first UNLESS the slug is read-only (`isReadOnlyComposioSlug`:
  the action starts with LIST/GET/FETCH/SEARCH/... and contains no write word; anything unrecognised counts as a write), and
  the card shows the real slug and arguments, never the model's label — this applies on every plan, Free included.
  Results taint the run (text others wrote). The
  planner and each turn are told which apps are connected (`APPS_NOTE` in agent.ts); with none connected they are told to
  point the person at Settings → Connected apps. Connect/disconnect live in Settings (`/settings/apps/connect` is a GET link,
  not a form, because a form post's redirect to Composio's sign-in would be blocked by `form-action 'self'`; it checks
  `Sec-Fetch-Site`). Account deletion removes every Composio connection first and stops (nothing deleted) if that fails;
  the data export lists connected app names. Tests: `tests/composio.test.ts`.
  Full-catalog plans get a "connect another app" picker in Settings backed by a `<datalist>` of `toolkitCatalog()` (the
  whole Composio catalog, cached 10 min; the SDK's list response drops its cursor so it is one large-page fetch) plus a
  GET form to `/settings/apps/connect`. Scoped plans see one row per allowed app with Connect buttons instead.
- Storage: Prisma Postgres via `remix/data-table` (`createPostgresDatabase(pool)`, table definitions in
  `app/data/tables.ts`) on one `pg` Pool shared with Better Auth and sized by `DB_POOL_MAX`; the pooled host is PgBouncer
  in transaction mode. Raw `sql` stays where the builder does not reach (`now()` arithmetic, `ON CONFLICT`, `DELETE ...
  RETURNING`, DDL). `db.migrate()` is not used on purpose: its runner takes a session-level advisory lock, which
  transaction pooling cannot keep on one backend, so `initDb` is idempotent DDL. Better Auth's tables are queried with
  raw SQL (reserved word `"user"`, camelCase columns) — `app/lib/db.ts`
  (`runs`, Better Auth tables, `goal_kv`, `signup_attempts`, `run_uploads`) and
  `app/lib/store.ts` (kv). `purgeStale()` runs hourly + at boot: expired
  sessions/verification rows and finished runs older than 30 days.
- Execution: one Modal Sandbox per run (`app/lib/box.ts`; the `modal` npm SDK lives in
  `app/lib/box-modal.ts` and reads `MODAL_TOKEN_ID`/`MODAL_TOKEN_SECRET` itself). App name, image and
  lifetimes are constants in `box-modal.ts`. Sandbox name persisted in
  `goal_kv` for crash resume. Free boxes get a deny-by-default egress
  policy (`FREE_BOX_ALLOWED_DOMAINS` + built-ins). `sandbox_browse` uses steel.dev
  sessions (`STEEL_API_KEY`); `sandbox_exec` runs shell commands in the same
  sandbox (all plans). Every `sandbox_exec` command is syntax-checked (`bash -n`
  via base64 probe) before it really runs. Runs whose plan includes
  `sandbox_exec` warm the sandbox eagerly at run start (`warmRunBox`). The box
  holds no secrets.
- Agent model: two backends behind one dispatch (`app/lib/modal-llm.ts`,
  `modalGenerateJson`), picked by `MODEL`: `modal` (default) = the self-hosted llama-server
  endpoint (`MODAL_LLM_URL` + optional `MODAL_LLM_TIMEOUT_MS`); `gemini` = `app/lib/gemini-llm.ts`
  (Google Gemini API, `GEMINI_API_KEY`, `GEMINI_MODEL` default `gemini-3.5-flash-lite` with one
  automatic fallback to `gemini-3.1-flash-lite` on any failure). Plan, turn, subagent helper
  loops, critic and Console chat all go through the same dispatch — there is no hosted-LLM
  fallback beyond the Gemini in-backend model fallback. All llama-server calls send
  `response_format: json_object` unless `MODAL_LLM_JSON_MODE=off`. Request routing, fastest first:
  1. `app/lib/intent.ts` — multi-class TF-IDF intent classifier (12 labels,
     verified identical to its sklearn source). Confident Discord intents go
     to `app/lib/fastlane.ts`, which builds the plan in code (slot grammars +
     live guild entity resolution, ~5ms, no model call); anything ambiguous
     returns null and falls through. `discord_other` and unplaceable clauses
     get a ranked slot-grammar fallback (`parseDiscordOther`) before giving up.
     Web-search prompts get the same treatment: `webSearchMultiPlan` (numbered
     or comma-separated topic lists, e.g. "search for: (1) X, (2) Y") and
     `webSearchPlan` (single query) in `fastlane.ts` emit `sandbox_web_search`
     steps with no model call; ambiguous or action-mixed prompts fall through.
  2. `modalGenerateJson` — the main model for everything the fast lane
     can't parse. (`gate.ts`'s `discordScore()` still feeds trajectory
     metadata only; the 350M specialist was removed.) Completed runs log
     one `[trajectory]` JSONL line (only when `LOG_TRAJECTORIES=1`; off by default because it
     writes prompts and tool outputs to process logs, which the privacy policy's 30-day deletion does not cover) (steps + answer + route/intent/gateScore +
     `backend` = `llmBackend()`, i.e. `modal`|`gemini` — filter on it when harvesting
     fine-tuning data so Gemini trajectories never mix into Modal training sets).
- Bot-facing JSON API also accepts `Authorization: Bearer $AGENT_API_KEY`.

## Env vars (see .env.example)

`DATABASE_URL` (Prisma Postgres pooled string), `DB_POOL_MAX` (optional), `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `BETTER_AUTH_API_KEY` (optional, infra dashboard), `MAILEROO_API_KEY`, `MAILEROO_FROM`, `MODEL` (`modal` default, or `gemini`), `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`, `MODAL_LLM_URL` (required when `MODEL=modal`), `MODAL_LLM_TIMEOUT_MS`, `MODAL_LLM_JSON_MODE`, `GEMINI_API_KEY` + `GEMINI_MODEL` (required when `MODEL=gemini`), `STEEL_API_KEY`,
`DISCORD_TOKEN`, `DISCORD_APP_ID`, `DISCORD_APP_PUBLIC_KEY`, optional `DISCORD_GUILD_ID` (bearer API key only), optional `AGENT_API_KEY`, optional `COMPOSIO_API_KEY` (turns on connected apps; unset = the feature is invisible) + `COMPOSIO_TOOLKITS` (Trial scope: unset or `*` = curated 25 connectors; a comma list can narrow but not expand access) + `COMPOSIO_FREE_TOOLKITS` (Free scope: comma slugs, default gmail,googlecalendar,googledrive,notion; `""` = no free access), `EXA_API_KEY` (Trial/operator web search) + `PARALLEL_API_KEY` (Free web search; each plan uses the other key when its own is unset), `PORT`, `NODE_ENV`.

Deploy: `render.yaml` (Render web service, `npm ci` / `npm start`; health check is `/healthz`, which does
not query the database because Prisma Postgres bills per query).

## Discord server linking (per user)
- Users link their own server: run `/link` in it (needs Manage Server; the command is registered at boot) → the bot
  replies privately with a 6-letter code (e.g. `DGF-GFJ`, 10 min, single use) → the user enters it in Console → Task.
- `POST /api/discord/interactions` verifies Discord's Ed25519 signature (`DISCORD_APP_PUBLIC_KEY`); set it as the
  Interactions Endpoint URL in the Developer Portal. Code: `app/lib/discord.ts`; tables: `discord_link_codes`,
  `discord_connections` (one server per account, one account per server).
- Discord tools get their guild from the run owner's connection (`guildForUser` in `runner.ts`), looked up before every
  Discord call. `DISCORD_GUILD_ID` is only the fallback for the operator bearer key.
- Console has two modes: Chat (`/api/controller/chat`; when it proposes a task the plan card appears inline in the chat
  with Run/Cancel) and Task (task history, approvals, and the same plan card for tasks typed there). Chat first tries
  `app/lib/replies.ts` — deterministic template replies for greetings, capabilities, plans, linking, status and
  out-of-scope requests (returns null on anything ambiguous, so the model path is unchanged for real work).
  Keyword rules only fire on question-shaped messages (`ask`) or short support statements (`say`), never on
  bare substrings — chat doubles as the task box, so "research competitor pricing" must reach the model. Tasks do NOT require
  a linked server — the connect card is shown inside Task as a section when Discord isn't linked, and the plan prompt
  tells the model to avoid discord_* tools until one is (`discordConnected` in `agentPreview`).

## Security notes
- Approval cards are built by `describeCall()` from the real tool + arguments, never from the model's `label`.
- Always approved by a person: destructive Discord tools, role add/remove, and every `http_request` (a GET can exfiltrate).
- `http_request` resolves DNS and re-checks every redirect hop against private ranges; `discord_send_message` sends
  `allowed_mentions: {parse: []}`.
- Rate limits use `clientIp()` (`app/lib/net.ts`), never the first `X-Forwarded-For` entry. JSON bodies are capped
  (`readLimitedText`). State-changing `/api/controller/*` calls must be same-origin (router.ts).

## Tests
- `npm test` runs `remix test --type server` over `tests/**/*.test.ts` (`remix/test` + `remix/assert`), then Node's built-in runner over
  `tests/**/*.node-test.ts`: those four files lean on `node:test`'s global `mock` and fake timers and have not been ported. No database, no network.
  CI (`.github/workflows/ci.yml`) runs `typecheck` and `test` on every push.
- They cover the security-critical pure logic: approval rules and approval-card text, Discord tool → API request
  building (and that IDs can't alter the path), private-address blocking, Discord signature checks and the `/link`
  command, link codes, client-IP/rate-limit/body-size/Origin helpers, email escaping, plan expiry, model-name check.
- Keep that logic free of database/SDK imports (see `app/lib/tool-rules.ts`, `net.ts`, `discord.ts`) so it stays testable;
  pass the database in (`LinkCodeStore`) instead of importing it.

## Sandboxes and usage caps
- Every run gets its *own* Modal sandbox (own network policy, nothing shared between people) and there is no limit on how
  many run at once. Modal reaps an idle box after its idle timeout; a reclaimed sandbox loses its files and the tool says so.
- Caps (tier.ts, env-tunable): runs/day `FREE_RUNS_PER_DAY`=10, `TRIAL_RUNS_PER_DAY`=100; shell minutes/day
  `FREE_SANDBOX_MINUTES_PER_DAY`=10, `TRIAL_SANDBOX_MINUTES_PER_DAY`=30. The operator bearer key is uncapped.
- Browser sessions bill per minute, so `sandbox_browse` sessions are limited by a gate (`DbSandboxGate` in
  `lib/gate-db.ts`, `steelGate` in `agent-tools.ts`): slots, waiters and idle/max-hold leases live in Postgres
  (`gate_holders`, `gate_served`), so any number of instances shares one budget. Grants serialize on a
  transaction-scoped advisory lock; expiry is lazy (stale rows deleted on the next acquire/touch). Caveat: the
  Steel session itself lives in the process that created it, so a slot evicted by another instance frees the DB
  row but that session is reaped by Steel's own inactivity timeout. `STEEL_SLOTS`=2 concurrent, idle release after
  `STEEL_IDLE_SECONDS`=60 (which also releases the Steel session), `STEEL_MAX_HOLD_SECONDS`=300, `STEEL_MAX_WAIT_SECONDS`=90.
  The in-memory `SandboxGate` (`lib/sandbox-gate.ts`) remains for tests.

## Future work (noted, not built)
- Sandbox tools possibly Trial-only (sandbox_exec/browse gated to full-access plans) — revisit
  if Free egress/exec abuse or cost becomes a problem; today Free gets exec with a 30s cap and
  registry-only egress.
- Streaming the model's own tokens and live `sandbox_exec` output (today: step-level progress only). A durable feed (Postgres
  LISTEN/NOTIFY or Redis) would make streaming work across instances.
- Composio: per-tool allow/deny lists per person, a per-day cap on app actions (today bounded by runs/day × 12 steps),
  approve-from-Discord buttons.
- Announcements section SHIPPED at `/announcements` (`app/pages/announcements.tsx`); homepage badge now reads "Live | Announcements". A blog section was considered and dropped.

## Security and run-state rules (keep these true)
- A run saves `state.current` ("chosen" before approval, "running" once its tool starts) together with the queue it
  came from. After a restart a "chosen" call is handled again (its approval is still on the run row); a "running"
  call is recorded as interrupted with an unknown outcome and is never executed a second time.
- `requiresApproval(tool, args, ctx)`: every `http_request` and the hard-to-undo Discord tools always ask. Once a run
  is tainted (it has read Discord content, web pages or HTTP responses), `sandbox_browse` and, on a Trial
  sandbox with open internet, `sandbox_exec` also ask, because injected text could be steering them to leak data.
- `http_request` goes through `safe-http.ts`: the private-address check runs inside the socket lookup (no DNS
  rebinding), redirects are re-checked, non-GET redirects to another site are refused, other headers are not
  forwarded cross-site, and bodies are read with a byte cap. Approval cards show the body and headers too.
- Full tool access is Trial or operator only; no plan, Free, or a failed plan lookup gets the restricted set.
- `setRunStatus` never overwrites `cancelled`; approval decisions and the daily run cap are single SQL statements
  (`decideRunApproval`, `createRunWithinLimit`).
- `sandbox_exec` runs under `bash -c` (the syntax check also uses bash, locally via `checkShellSyntax`); command
  output is capped as it streams.
- Form posts (`/login`, `/plan`, ...) get the same Origin check as the Console API; login failures, password-reset
  and verification emails are throttled in `controller.tsx` (Better Auth's own limiter does not see these calls).

## Onboarding and data controls
- `/welcome` (`pages/welcome.tsx`): new accounts are redirected here from the Console address until
  `user."onboardedAt"` is set ("Open the Console" and "Skip setup" both set it). It has no site chrome, only the
  interactive steps: one card at a time on a dimmed screen with a black instruction box (`ui/tour.tsx` +
  `ui/tour-engine.ts`; steps and wording are `data-tour-*` attributes). The practice run and wording quiz are
  client-only and never call the server; linking posts to `/welcome/link`. Without scripts every card is listed.
  Progress is kept in `sessionStorage`. Flash messages are short codes in the URL (`?n=linked`), never text.
- `/settings`: export (`/settings/export`), disconnect server, delete run history, delete account (password + typing
  DELETE; shares the login throttle). All deletion goes through `lib/account-data.ts`, which cancels running runs and
  shuts down their sandbox first. `deleteAccountData` is one transaction; sessions and login accounts cascade from the
  `user` row. If you add a table keyed by user, add it to `deleteAccountData` and to `exportPersonalData`.
- `lib/plan-check.ts`: model-written plans are checked against the live server (channels and roles) before the person
  sees them; approval cards show real names via `nameMap`/`fetchMemberName`.
- Fast lane keeps the person's capitalization for message text and names (`original()` in `fastlane.ts`), and quoted
  text is masked before looking for "and"/"then"/commas (`maskQuotes`).
