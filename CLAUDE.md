# CLAUDE.md — rules for AI-assisted work on this repository

`REQUIREMENTS.md` is the implementation contract. Read it, then the relevant code, before changing anything.

## Stack (do not change silently)
TypeScript everywhere · Next.js 15 (App Router) + Tailwind v4 + TanStack Query in `apps/web` · Express 5 API and a separate worker process in `apps/api` · PostgreSQL 17 + pgvector + full-text search · Drizzle ORM for queries, plain SQL migrations · zod contract in `packages/shared` · OpenAI SDK (configurable models) · Vitest + Supertest + Playwright · Docker Compose.
No Redis, no vector database, no agent frameworks, no microservices. Propose any new dependency with a reason first.

## Layout
- `apps/api/src/modules/{auth,documents,conversations,rag}`: routes + services; RAG stages live in `modules/rag/{parser,chunker,embeddings,retrieval,generation,citations,provider}.ts`
- `apps/api/src/workers`: ingestion (leased job claims, atomic activation), cleanup (durable file removal, orphan sweep)
- `apps/api/migrations/*.sql`: forward-only schema; `src/database/schema.ts` is a typed mirror and must be kept in sync
- `apps/web/src/app/api/v1/[...path]/route.ts`: same-origin proxy to the API (runtime `API_INTERNAL_URL`)
- `fixtures/`: synthetic PDFs (regenerate with `npm run fixtures`, deterministic)

## Invariants: never break these
1. **Identity comes from the verified session only** (`req.user`). Never accept user ids or ownership from request bodies or queries.
2. **Every query on documents, versions, chunks, conversations or messages is scoped by the owner.** Foreign ids and malformed ids both return the same 404 (`parseId`, `notFound`).
3. **Retrieval eligibility lives in SQL**, inside the ranking query, before ORDER BY/LIMIT: `documents.user_id = $user AND status = 'READY' AND deleted_at IS NULL AND chunks.version_id = documents.active_version_id`. Never retrieve globally and filter in application code.
4. **Activation is atomic.** Chunks are inserted in the same transaction that sets `active_version_id`, under `SELECT … FOR UPDATE` on the document, only if the version is still `intended_version_id`, the document isn't deleted and this claim still owns the job.
5. **Answers are revalidated before they are persisted.** Lock evidence documents `FOR SHARE` in id order and discard the answer (409) if any source changed. Replace and delete take `FOR UPDATE`.
6. **Deletion is complete or visibly pending.** The document stays `DELETING` until every `cleanup_jobs` row is gone. Dependent answers have their content removed (`source_status = 'REMOVED'`), including answers that also cite other documents.
7. **Model output is untrusted.** It must validate against `modelAnswerSchema`, and every cited ID must be one the server sent. Excerpts, pages and document names are resolved server-side. Render as plain text: no `dangerouslySetInnerHTML`, no markdown-to-HTML.
8. **Document text and questions are data, not instructions.** They go only in the user message, escaped (`escapeForPrompt`). The system prompt is constant.
9. **Never log** document text, excerpts, questions, answers, passwords, cookies or tokens. Log ids, counts, durations, error names.
10. **Embedding dimension is 1536** (`vector(1536)`). Changing the model's dimension requires a migration.

## Safety boundaries for the assistant
- Never read or print `.env` or any secret; never commit `.env`, uploads (`storage/`), or `*.zip` files (the reference archive contains third-party secrets).
- Don't push, force-push or rewrite history without explicit permission. Commit in small, meaningful steps (Conventional Commits).
- Don't run destructive commands on data you didn't create (`docker compose down -v` on the dev project deletes the user's database). The e2e stack uses project `di-e2e` and may be torn down freely.
- The mock provider (`LLM_PROVIDER=mock`) is a test double. Never present its output as model quality. Report real-provider results only when actually run.
- Don't claim a feature or test passes unless you ran it. Record real AI mistakes in `AI_USAGE.md`.

## Commands
```bash
npm install                      # once (workspaces)
docker compose up -d db          # Postgres for host-side dev/tests (127.0.0.1:55432)
npm run typecheck && npm run lint
npm run test:unit                # pure logic (chunking, fusion, citations, layout, sanitizing)
npm run test:integration         # real Postgres (*_test database), mock provider
npm run e2e:up && npm run test:e2e && npm run e2e:down   # Playwright against compose (port 3100)
npm run dev:api / dev:worker / dev:web                   # local dev (reads ./.env)
npm run fixtures                 # regenerate synthetic PDFs
npm run eval -- http://localhost:3000                    # opt-in real-provider evaluation
```

## Workflow
1. Restate the requirement and the invariant it touches. Find the existing code path first.
2. Change the smallest surface that satisfies it, and keep `schema.ts` aligned with SQL.
3. Add or adjust a test at the right level: unit for pure logic, integration for DB/lifecycle/isolation, e2e for user-visible flows.
4. Run typecheck, lint, unit and integration tests (and e2e for UI or flow changes) before committing.
5. Update README/AI_USAGE when behaviour, limits or decisions change.
