# Document Intelligence

A multi-user web app for asking questions about your own private PDFs. Answers come only from your current, ready documents, and every claim cites the document and page it came from. When the documents don't support an answer, the app says so instead of guessing.

**Stack:** TypeScript · Next.js 15 + Tailwind v4 + TanStack Query · Express 5 API + separate worker · PostgreSQL 17 with pgvector and full-text search · Drizzle ORM + SQL migrations · OpenAI SDK · Vitest, Supertest, Playwright · Docker Compose.

---

## 1. Quick start (Docker)

Prerequisites: Docker with Compose v2.24+ and a Groq or OpenAI API key.

```bash
cp .env.example .env
# Edit .env and set at least:
#   POSTGRES_PASSWORD (and the same value inside DATABASE_URL / TEST_DATABASE_URL)
#   SESSION_SECRET    node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
#   LLM_PROVIDER=groq and GROQ_API_KEY (or use the OpenAI default)
docker compose up --build
```

In Groq mode, the API and worker use the internal Docker service `embeddings` for document and query vectors. The build downloads a checksum-pinned quantized BGE-small-en-v1.5 model. Inference runs locally on CPU. English is the target language. Long chunks use overlapping token windows. Only answer generation sends the question and relevant excerpts to Groq.

The worker fills missing `chunks.bge_embedding` vectors in batches when idle after startup. Existing 1,536-dimensional vectors and citation IDs are preserved. New Groq-mode uploads populate only the 384-dimensional column. Switching back to a hosted embedding model requires re-indexing those uploads for vector search.

- App: <http://localhost:3000> (change with `WEB_PORT`; also set `APP_ORIGINS` to the new origin)
- Health: <http://localhost:3000/api/v1/health>
- Postgres is published to `127.0.0.1:55432` only, for host-side tests.

Services: `db` (pgvector/pgvector:pg17), `api` (applies migrations at start, then serves), `worker` (ingestion and cleanup) and `web` (Next.js standalone). Named volumes `pgdata` and `uploads` persist data across restarts.

> **No API key?** Set `LLM_PROVIDER=mock` to run the whole system offline with a deterministic test double. It is not a language model: it quotes the best-matching evidence sentence, or abstains. Use it for demos of the plumbing and for automated tests only.

### Local development (without containers for the app)

```bash
npm install
docker compose up -d db
npm run dev:api      # http://localhost:4000 (applies no migrations; run `npm run migrate -w @di/api` first)
npm run dev:worker
npm run dev:web      # http://localhost:3000; proxies /api/v1 to API_INTERNAL_URL (default http://localhost:4000)
```

## 2. Tests and quality checks

| Command | What it runs | Needs |
|---|---|---|
| `npm run typecheck` | `tsc` for shared, api, web | — |
| `npm run lint` | ESLint (typescript-eslint, react-hooks) | — |
| `npm run test:unit` | chunking, fusion, citation validation, prompt escaping, PDF layout and table reconstruction, filename/id sanitizing, rate-limit keys, and the OpenAI SDK adapter against a local HTTP stub (request shape, strict structured output, refusal handling) | — |
| `npm run test:integration` | Supertest against the real API and Postgres (a dedicated `*_test` database, created automatically) with the mock provider: auth/CSRF/session revocation, tenant isolation and the canary, ingestion failures and retries, lease recovery, RAG behaviour, replacement and deletion races, storage-cleanup failure | `docker compose up -d db` |
| `npm run e2e:up && npm run test:e2e && npm run e2e:down` | Playwright (Chromium) against a separate compose project (`di-e2e`, port 3100, `.env.e2e`, mock provider) | Docker, `cp .env.e2e.example .env.e2e` on first setup, `npx playwright install chromium` |
| `npm run eval -- http://localhost:3000` | Opt-in **real-provider** evaluation against a running stack: known facts and pages, table lookup, long PDF, multi-document, abstention, conflict, injection. Writes `eval/results-*.json` | a stack running with `LLM_PROVIDER=openai` |

Integration tests, Playwright tests and evaluation generate synthetic PDFs locally. Generated PDFs and evaluation results stay out of Git.

## 3. Architecture and data flow

```
Browser ──same origin──▶ Next.js (web)
                           └─ /api/v1/* route handler: streaming proxy (cookies stay first-party)
                                   ▼
                         Express API ──▶ PostgreSQL (+pgvector, FTS)
                           │   ▲               ▲
              private files│   │ jobs (rows)   │ chunks/vectors
                           ▼   │               │
                       /data/uploads ◀── Worker ──▶ OpenAI (embeddings, chat)
```

**Upload → index**
1. `POST /documents` streams each file to a private temp file (multer disk storage, size/count limits). The server checks the `%PDF-` signature and computes a SHA-256 checksum. Duplicates within the same user are reported; other users are never consulted.
2. The file is renamed to a server-generated key (`<uuid>.pdf`). One transaction then creates the logical `document`, `document_version` and a durable `ingestion_job`, and the API returns **202**. If the transaction fails the file is removed. If the process dies in between, the worker's orphan sweep removes unreferenced files older than an hour.
3. The worker claims jobs with `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED)`. Each claim has a lease (heartbeat-extended), bounded attempts and exponential backoff. An expired lease means the worker died, and the job is reclaimed.
4. PDF.js extracts positioned text per page. Lines are rebuilt from item coordinates and split into cells on wide horizontal gaps. Consecutive multi-cell lines that align with a header become a **table**; a table that ends one page and resumes at the top of the next is continued, dropping a repeated header row. Large single lines become headings and the rest are merged into paragraphs. The ingestion worker runs local Tesseract OCR on pages with no text or only a page number. It processes one page at a time and preserves page numbers for citations. Encrypted, corrupt and unreadable PDFs fail with a clear message.
5. Chunking packs sentence, heading and table-row units up to `CHUNK_SIZE_TOKENS` (800, cl100k tokens). It never splits a unit, repeats the section heading and the table column header in every chunk, and overlaps up to `CHUNK_OVERLAP_TOKENS` (120) of trailing prose. Table rows are rendered as `Header: value | …`, so each row is self-describing. Every chunk records page spans so a citation can point at the exact page of its excerpt.
6. Embeddings are created in batches (the SDK retries 429/5xx with backoff, and the job retries again).
7. **Activation**, in one transaction under the document row lock: verify the version is still the intended one, the document isn't deleted and this claim still owns the job. Then insert the chunks, set `active_version_id` and mark `READY`. Otherwise everything is discarded. Partial or failed versions are never searchable because retrieval only ever joins on `active_version_id`.

**Question → answer**
1. Validate that the conversation belongs to the user and that any `documentIds` subset belongs to them (a foreign id gets 404, never a silently widened search).
2. Embed the question. On follow-ups, the previous user question is prepended so references resolve; retrieval is fresh every turn.
3. **Hybrid retrieval in a single SQL statement.** An `eligible` CTE restricts to the caller's non-deleted `READY` documents and their active versions, plus the optional subset. Exact cosine search (top 20) and `websearch_to_tsquery` full-text search (top 20) both run *inside* that scope. The results are fused with reciprocal rank fusion (k = 60), and the top 6 are kept within a token budget.
4. The evidence gets server-generated IDs (`S1…S6`). The prompt has a fixed system message, and the evidence, bounded history and question go in delimited, HTML-escaped blocks in the user message. Structured output (`json_schema`, strict) returns `{answer, insufficientEvidence, citations}`.
5. **Validation.** Output must be valid JSON matching the schema, and every cited ID (inline `[S1]` or listed) must be one we sent. A non-abstaining answer must contain at least one inline citation. Invalid output is retried once, then replaced by a safe abstention.
6. **Revalidation before persisting.** The evidence documents are locked `FOR SHARE` in id order. If any has been deleted, replaced or deactivated meanwhile, the answer is discarded (409 `SOURCES_CHANGED`). Otherwise the question, answer and provenance (`message_sources`: chunk, version, document, pages, with no copied text) are stored atomically. Excerpts, document names and pages are resolved from current data when messages are read.

## 4. API overview (`/api/v1`)

| Method | Path | Notes |
|---|---|---|
| POST | `/auth/register`, `/auth/login` | `{email, password}`; sets an HttpOnly session cookie |
| POST | `/auth/logout` | revokes the server-side session |
| GET | `/auth/me` | current user |
| POST | `/documents` | multipart `files` (1–10 PDFs) → `202 {results:[accepted|duplicate|rejected]}` |
| GET | `/documents`, `/documents/:id` | owned documents with current version, status, error, `cleanupPending` |
| GET | `/documents/:id/file[?versionId=]` | authorized PDF stream (active version, or the one processing); superseded versions → 404 |
| POST | `/documents/:id/versions` | multipart `file`: explicit replacement → 202 |
| POST | `/documents/:id/retry` | only for `FAILED` → 202, otherwise 409 |
| DELETE | `/documents/:id` | → 202, `DELETING` until storage cleanup completes |
| POST/GET | `/conversations` | create / list (`limit`, `offset`) |
| GET/POST | `/conversations/:id/messages` | history / ask `{question, documentIds?}` → `201 {userMessage, assistantMessage}` |
| DELETE | `/conversations/:id` | 204 |
| GET | `/health` | `{status, database}`, nothing sensitive |

Errors are always `{"error": {"code", "message", "requestId"}}`. The API returns 400 for invalid input, 401 for unauthenticated, 404 for missing, foreign or malformed ids alike, 409 for lifecycle conflicts, 413 for oversize uploads, 429 when rate-limited, 502 for provider failures and sanitized 5xx otherwise.

## 5. Security boundaries

- **Authentication.** Passwords use Argon2id (`@node-rs/argon2`). Login runs a dummy verification for unknown emails, so timing doesn't reveal which emails exist. The session is an HS256 JWT that references a `sessions` row, checked on every request: logout and expiry revoke it server-side. The cookie is `HttpOnly`, `SameSite=Lax` and `Secure` when `COOKIE_SECURE=true`.
- **CSRF.** Double-submit token (a readable `di_csrf` cookie echoed in an `x-csrf-token` header) on every state-changing request, plus an Origin allow-list (`APP_ORIGINS`) and SameSite cookies.
- **CORS.** None. The browser only talks to the web origin, and the API is reached through the same-origin proxy.
- **Authorization.** Every data path is scoped by `user_id`, derived only from the session, including retrieval (in SQL), file streaming, the worker (which only touches the version it claimed) and citation resolution.
- **Files.** Stored under random keys outside any web root (`/data/uploads`), never served statically, `Cache-Control: private, no-store`. Display names are sanitized and never used as paths.
- **Limits.** Upload size and count, page limit, JSON body 32 KB, question 2000 chars, rate limits (login/registration per target email, API per session, questions per user; per-IP fallback for anonymous traffic), model timeout and bounded retries, statement timeout.
- **Model.** The model has no tools, database access or secrets, and sees only the caller's eligible evidence. Its output is schema- and citation-validated and rendered as plain text (no HTML).
- **Logs.** Structured pino JSON with request and job IDs, durations and error names. Content fields are redacted, and code never logs text, excerpts, questions, answers or tokens.
- **Defence in depth not implemented:** Postgres row-level security (application-level scoping is enforced and tested instead).

## 6. Retrieval and citation strategy

- **Exact, scoped vector search** with no ANN index. Filtering happens before ranking, so recall within a user's documents is exact and there is no "global top-k then filter" leak. Add HNSW only when measured necessary, and then re-verify scoped recall.
- **Full-text search** with an OR-of-terms `websearch_to_tsquery`, so exact identifiers and numbers (`ORCHID-7741`, `$480.00`) are found even when embeddings blur them. RRF merges the two rankings without score calibration.
- **Citations are IDs, not text.** The model can only point at evidence the server provided. The server attaches document name, version, page and an excerpt chosen as the chunk sentence that best overlaps the answer, mapped to its own page.
- **Groundedness:** ID validation proves the citations are real, *not* that they entail the claim. The opt-in evaluation checks expected facts and pages; faithfulness beyond that isn't proven.

## 7. Replacement, deletion and retention semantics

**Replacement** (`POST /documents/:id/versions`) happens in one transaction:
- The new version becomes `intended_version_id` and `active_version_id` is cleared, so old content is **immediately ineligible**.
- Jobs for older versions are cancelled, their chunks deleted and their files queued for cleanup.
- Answers citing the document are marked `STALE`: their sources show "no longer available" and the UI labels them outdated.

If processing of the new version fails, the document is `FAILED` and **nothing falls back to old content**; the user can retry or upload again. A slower job for an older version can never activate, because activation requires `intended_version_id = version` and the claim's attempt number. A question asked during replacement sees "no ready documents" for that document.

**Deletion** (`DELETE /documents/:id`) happens in one transaction:
- The status becomes `DELETING` (retrieval and preview are blocked immediately) and the active and intended versions are cleared.
- Jobs are cancelled and all chunks, vectors and keyword data are deleted.
- **Every answer that cited the document has its content removed**, including answers that also cited other documents, and its provenance rows are deleted.
- `cleanup_jobs` rows are queued for each stored file.

The worker deletes the files with unlimited retries and capped backoff. Only when no cleanup rows remain is the document row hard-deleted (cascading the version metadata). Until then the UI shows "Deleting (cleanup pending)". An in-flight ingestion job cannot resurrect the document, because activation re-checks `deleted_at` under the row lock.

**Retention policy**
- Superseded versions keep only a metadata row (number, checksum, size, status); their chunks are deleted at replacement time and their files once cleanup succeeds. That metadata exists so stale citations can show what changed. It is removed when the document is deleted.
- User-authored questions are kept after a document is deleted. They are the user's own text, not derived from the document, and deleting the conversation removes them. Assistant answers derived from the document are removed.
- Conversation context sent to the model includes only recent user questions and answers whose sources are still `CURRENT`. Stale and removed answers are never reused.
- No caches of private results exist (no Redis). TanStack Query caches only in the user's own browser tab and is invalidated after lifecycle changes.

**Outside application control:** text sent to OpenAI for embeddings and answers is processed under OpenAI's API data policies, including their retention windows. Deleting a document here can't erase that, and it doesn't erase Postgres backups or volume snapshots you make yourself.

## 8. Design decisions and trade-offs

- **Eligibility before the model.** The decision I'd defend first: authorization and current-version checks are enforced *in the retrieval SQL* and re-checked under lock before an answer is stored, so unauthorized or superseded text never reaches the model, the response or the database.
- **Postgres as the queue** (`SKIP LOCKED` plus leases) instead of Redis: one durable system, transactional with the data it changes.
- **Hand-written SQL migrations** plus a tiny advisory-locked migrator. The SQL holds the invariants (composite FKs keep active/intended versions inside their own document, CHECKs tie status to versions); Drizzle provides typed queries.
- **A runtime proxy route instead of `next.config` rewrites.** Rewrites are baked in at build time in standalone output; the route handler reads `API_INTERNAL_URL` at runtime and streams bodies.
- **The mock provider** makes every automated test deterministic and lets the whole stack run without a key. It is never used unless `LLM_PROVIDER=mock`.
- **Abstain rather than guess.** Invalid or uncited model output becomes an explicit insufficient-evidence answer.

## 9. Known limitations and largest risks

- **Not verified with the real OpenAI provider in this environment** (no API key was available). The OpenAI integration is implemented (structured outputs, timeouts, retries) and typechecked, but the real-provider evaluation has not been run. Run `npm run eval` before relying on answer quality.
- **Model faithfulness:** citation validation can't prove that a cited passage entails the claim, and prompt injection is mitigated (isolation, escaping, a fixed system prompt, no tools, output validation), **not** prevented.
- **Layout heuristics:** tables are rebuilt from text positions. Tables without clear column gaps, merged cells and rotated text may be read as paragraphs. Two-column prose is detected and read column by column; three or more columns are not. OCR supports printed English. Low-resolution scans and handwriting can produce errors. Image content on pages with native text may be skipped. Docker includes Tesseract. For host workers and tests, install Tesseract 5 with English data and check that `tesseract --list-langs` includes `eng`.
- **Page limit** is enforced by the worker (the document becomes `FAILED`), not at upload time.
- **Scaling:** exact vector search is linear in a user's chunk count, and rate limits are in-memory (single API instance). A large corpus needs an ANN index with a scoped-recall check, and multiple API instances need a shared limiter.
- **IP-based rate limiting** (only the fallback for anonymous requests) trusts the `X-Forwarded-For` header the web tier forwards, which a client can forge. The abuse-relevant limits are keyed on email, session and user instead. In production, put a trusted reverse proxy that overwrites the header in front of `web`.
- **Duplicate detection** is best-effort: two simultaneous uploads of the same file can both be accepted.
- `npm audit` reports advisories in PostCSS 8.4.31, which Next.js 15 pins. It runs only at build time on this repo's own CSS; upgrading to Next 16 removes it.

## 10. Excluded (by scope)

OAuth/social login, email verification, password reset, organizations, admin dashboard, streaming responses, non-PDF formats, Postgres RLS, analytics, a deployed URL and a recorded demo video.

## 11. Repository layout

```
apps/api/      Express API + worker (src/{config,database,middleware,modules,workers}), migrations/, scripts/, tests/
apps/web/      Next.js app (src/{app,components,features,lib})
packages/shared/  zod request schemas and response types shared by both
fixtures/      synthetic PDFs with known answers (npm run fixtures)
tests/e2e/     Playwright specs
eval/          evaluation results
```

See [`CLAUDE.md`](CLAUDE.md) for the AI coding rules and invariants, and [`AI_USAGE.md`](AI_USAGE.md) for how AI assistance was used and verified.
