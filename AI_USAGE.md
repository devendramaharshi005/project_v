# AI usage

## What was used
The whole implementation was written by **Claude Code (model: Claude Opus 5.5)** in one working session, driven by the repository owner. The owner supplied:

- `REQUIREMENTS.md` (the implementation contract), and
- this prompt: *"setup the claude project files, make the project according to the @REQUIREMENTS.md; also if you want any reference you can take it from paperchat. setup the docker compose for backend, also let me know if you need any clarity apart from this. make minimum changes that i can justify but it should be robust. test with playwrite."*

"Paperchat" was a reference archive (a Python/FastAPI + Qdrant + OpenSearch + Redis project). It was inspected only for ideas such as model and config naming. No code was copied, because the required stack is different (TypeScript/Express/pgvector). The archive contains a `.env` with credentials: it was never read into the project, is git-ignored (`*.zip`), and its keys were **not** used.

Claude Code also consulted a separate reviewer model ("advisor") twice, before choosing the architecture and before finishing. The advice adopted included: git-ignore the archive before the first commit; use a runtime proxy route instead of build-time rewrites; avoid `.sh` entrypoints (CRLF); keep eligibility, activation and revalidation invariants in SQL; run Playwright against the real compose stack.

## How the output was verified
Nothing below is claimed without being run in this session.

| Check | How |
|---|---|
| Types | `npm run typecheck` (shared, api, web) |
| Lint | `npm run lint` |
| Unit tests | `npm run test:unit`: chunking, RRF fusion, keyword-query sanitizing, citation validation, prompt escaping, PDF layout/table reconstruction, filename/id sanitizing |
| Integration tests | `npm run test:integration` against real Postgres + pgvector (dedicated `docintel_test` DB) with the deterministic mock provider |
| Spikes before building | pdfjs-dist v6 text extraction in Node (positions returned), argon2id hashing, OpenAI SDK v7 structured-output types |
| Production images | `docker compose up --build`: all four services healthy, migrations applied in-container, then a curl smoke test through the web proxy (register → upload → READY → cited answer on page 2 → authorized PDF stream) |
| End-to-end | Playwright (Chromium) against an isolated compose project (`di-e2e`, `.env.e2e`) |
| Visual check | Screenshots of the workspace, plus a full Chromium run confirming the citation preview opens the PDF at the cited page |
| OpenAI adapter | Real SDK client exercised against a local HTTP stub (no key): embeddings order and dimension check, `json_schema` strict request, model and temperature handling, refusal → abstention |
| Real provider | **Not run.** No OpenAI key was available. `npm run eval` was run against the mock stack only to check that the script itself works |

## Real AI mistakes, and how they were caught
All of these happened during this session.

1. **Sentence splitter dropped decimal points.** The first regex, `/[^.!?]+(?:[.!?]+(?=\s|$)|$)/g`, cannot match a `.` that isn't followed by whitespace, so `"$10.50"` would have been stored as `"$10"` + `"50"`. That breaks the requirement to preserve exact numbers. *Caught* by re-reading the chunker before running it. *Fixed* with `/.+?(?:[.!?]+(?=\s|$)|$)/gs` and a regression unit test ("does not split decimals or identifiers").
2. **Chunk overlap silently did nothing.** Prose units were sentence groups of up to 75 % of the chunk size, so a 120-token overlap could never carry a whole unit forward. *Caught* by the unit test "repeats the section heading and overlaps trailing sentences", which failed. *Fixed* by making each sentence a unit and rejoining same-paragraph sentences with spaces when rendering.
3. **Array parameter expanded into a tuple.** In the answer-revalidation query, Drizzle's `sql` template expanded a JS array into `($1, $2, $3)::uuid[]`, which is invalid SQL, so every question returned 500. *Caught* by the integration tests (10 failures with 500s); the cause was found by enabling an opt-in test log level. *Fixed* with `sql.param(array)` so the driver binds one array parameter.
4. **pdfjs-dist API drift.** The parser passed `isEvalSupported` and called `pdf.destroy()`, neither of which exists in pdfjs-dist v6. *Caught* by `tsc`. *Fixed* by using `pdf.loadingTask.destroy()`.
5. **Escaping bugs in generated patch scripts.** A Python/Node one-off patch turned `'\n'` into real newlines inside TypeScript string literals, and later a `\/\/` regex into `///`. *Caught* by `tsc` (unterminated string) and a tsx transform error. *Fixed* with precise edits.
6. **The eval script hit an unrelated local service.** `npm run eval -- --base http://localhost:3001` lost `--base` when the root script forwarded to the workspace, so the script fell back to its hard-coded default `http://localhost:3000`. On this machine a different Node application was listening there, and it received one `GET /api/v1/health` request. *Caught* by the JSON parse error. *Fixed* by removing the default: the target URL is now required (positional argument or `EVAL_BASE_URL`).

7. **Rate limits could be bypassed by forging `X-Forwarded-For`.** All limiters were keyed by IP, and the IP came from a header the client controls (the web proxy forwards it; Next.js only fills it in when absent). The e2e config raises the auth limit, so no test could notice. *Caught* in the final advisor review and confirmed with curl: each new forged address got a fresh bucket. *Fixed* by keying login/registration on the normalized email and API usage on the session (IP only as the anonymous fallback), with a unit test, then re-checked with curl (29 → 28 → 27 across three forged IPs).
8. **The worker had no real healthcheck.** Compose reported it "Healthy" only because no check was defined, although REQUIREMENTS §11 asks for one. *Caught* in the same review. *Fixed* with a heartbeat file written by the maintenance loop and a compose healthcheck on its age.

9. **Two-column pages were parsed as tables.** The layout code split lines on wide gaps, so the gutter of two-column prose looked like a table and sentences from both columns were interleaved. Every synthetic fixture was single-column, so all tests passed. *Caught* by ingesting a real PDF (IRS Form W-9): all 18 chunks were flagged as tables. *Fixed* by detecting a gutter with prose on both sides and reading column by column, with a unit test.

## Where human judgement is still needed
- Run `npm run eval -- <url>` with a real `OPENAI_API_KEY` and review the answers. The mock provider proves the plumbing, not answer quality.
- Review the retention decisions in README §7 (e.g. keeping user-authored questions after document deletion) against your privacy requirements.
