# Document Intelligence — Product Requirements and Technical Specification

## 1. Objective
Build a secure multi-user web application that allows users to register, upload private PDF documents, and ask natural-language questions using retrieval-augmented generation (RAG). Answers must be grounded in current, authorized documents and include verifiable citations. Prefer an explicit insufficient-evidence response to an unsupported answer.

Build the application from scratch. Do not use a ready-made document-chat product or template. Prioritize correctness, privacy, maintainability, and reproducible execution over feature count.

## 2. Technology stack
Mandatory: TypeScript throughout application code, Next.js frontend, Tailwind CSS, Express.js backend.

Recommended implementation choices:
- npm workspaces monorepo; strict TypeScript.
- PostgreSQL with pgvector and PostgreSQL full-text search; Drizzle ORM with SQL migrations.
- Zod for runtime validation; TanStack Query for frontend server state; shadcn/ui and Lucide for UI.
- Argon2id or bcrypt for password hashing; signed JWT in HttpOnly cookies, with server-side session revocation or short-lived tokens and appropriate session handling.
- PDF.js for page-aware text and positional extraction; implement table reconstruction where possible.
- OpenAI SDK with configurable chat and embedding models; default embedding model text-embedding-3-small (1536 dimensions). Keep embedding dimensions consistent with schema.
- Private local persistent file storage; PostgreSQL-backed durable ingestion jobs; separate worker process.
- Vitest, Supertest and Docker Compose.

Implement the RAG pipeline directly. Avoid unnecessary microservices, agent frameworks, dedicated vector databases and Redis. Alternative supporting libraries are acceptable if justified. Never silently change the mandatory stack.

## 3. Functional requirements

### FR-01 Authentication and authorization (P0)
- Signup, login, logout and current-user endpoint; unique normalized email; hashed passwords.
- Protected workspace and APIs. Derive user identity from verified authentication, never from client-supplied ownership fields.
- Enforce ownership on documents, versions, previews, conversations, messages and retrieval. Return consistent 404 or 403 for unauthorized resources without disclosing private metadata.
- Configure cookies, CSRF protection, CORS and rate limits appropriately for the deployment. Prefer same-origin API routing. Revoke sessions on logout where applicable.

### FR-02 Document management (P0)
- Upload one or more PDFs, list owned documents, show filename, version, upload time, status and processing errors; allow retry, replacement and deletion.
- Validate file signatures, allowed formats, size and page limits; sanitize names, generate storage keys, and prevent path traversal. Stream uploads with bounded resource use. Files must not be served publicly.
- Return 202 after durable acceptance; process asynchronously. Display UPLOADED, PROCESSING, READY, FAILED and DELETING states as appropriate. Poll status in frontend.
- Provide authenticated PDF preview/download and page navigation from citations.
- Detect duplicates within the same user's scope using checksums (P1); never expose cross-user duplicate information.

### FR-03 Document ingestion (P0)
1. Persist file and create document version and durable job; handle partial failures between storage and DB.
2. Claim jobs atomically; support bounded retries, leases/recovery and idempotent processing.
3. Extract page-aware text and positional layout; preserve headings, meaningful paragraphs, and table row/column relationships. Represent tables as structured text with headers repeated when split. Handle multi-page tables where feasible.
4. Detect empty or unreadable extraction; mark unsupported scanned/encrypted/corrupt PDFs with clear errors instead of pretending they were indexed.
5. Chunk on semantic boundaries, preserve page numbers/ranges, order and metadata. Initial configuration: 800 tokens, 120 overlap; tune with fixtures and respect embedding limits.
6. Batch embeddings with retry/backoff; persist chunks, vectors and keyword-search data.
7. Atomically mark version READY and activate only if it is still the intended version and document is not deleted. Failed or partial versions must never be searchable.

### FR-04 Chat and retrieval (P0)
- Create conversations, send questions, view history and delete conversations. Allow searching all ready owned documents or a validated subset.
- Embed query; retrieve only authorized, current, ready versions. Scope candidates before ranking and limiting. Start with exact scoped vector search for small datasets; optimize only when measured.
- Hybrid retrieval (P1): vector similarity and PostgreSQL full-text search, initially top 20 each, merge with reciprocal rank fusion and select approximately 6 evidence chunks. Keep configuration adjustable. Preserve exact identifiers, numerical values and table context.
- Build a bounded evidence context; assign server-generated evidence IDs. Treat document text and user questions as untrusted data, not privileged instructions.
- Generate structured output containing answer, cited evidence IDs and insufficient-evidence status. Every material factual claim must have supporting evidence. If evidence is insufficient, ambiguous or contradictory, abstain or explain the conflict with citations. Do not invent facts.
- Validate output schema and citation IDs against retrieved evidence; reject malformed or fabricated citations. Resolve document names, version IDs, page numbers and excerpts server-side. Citation ID validation is necessary but does not prove factual entailment; evaluate groundedness separately.
- Do not give the model privileged tools, arbitrary database access, secrets or unrelated users' content. Render model output safely, without raw HTML execution.
- Do not blindly pass prior assistant answers as evidence; retrieve fresh sources for every turn. Use only bounded, still-valid conversation context for follow-up questions. Revalidate source ownership/version before persisting or returning a generated answer; discard results if sources became invalid during generation.
- Streaming is optional; prefer validated complete responses first.

Example response:
```json
{"answer":"The notice period is 30 days [S1].","insufficientEvidence":false,"citations":[{"id":"S1","documentId":"uuid","versionId":"uuid","documentName":"contract.pdf","pageNumber":4,"excerpt":"Either party must provide 30 days notice."}]}
```

### FR-05 Version replacement (P0)
- Model a logical document separately from its versions. Replacement is explicit, not inferred solely from filenames.
- On accepted replacement, immediately make the previous version ineligible for retrieval; show the replacement processing state. If processing fails, do not silently fall back to old content.
- Activate the latest intended version atomically on successful processing. Prevent competing jobs from reactivating older versions.
- Mark prior answers citing superseded content as stale; prevent their reuse as current evidence. Remove or clearly label stale previews and citations according to documented retention policy.
- Retain superseded versions privately only if needed for lifecycle management; do not expose them as current evidence. Document retention decisions.

### FR-06 Deletion and privacy (P0)
- Immediately block document retrieval and preview upon deletion request.
- Cancel or invalidate jobs; prevent in-flight workers from resurrecting deleted content. Remove original files, all versions, chunks, vectors, search data, and dependent answer content/citation references (including mixed-source answers) and invalidate caches. Remove or invalidate any stored conversation context derived from deleted documents; explain the policy for user-authored questions.
- Use transactional database changes and durable, retryable storage cleanup; do not claim deletion complete until controlled storage cleanup succeeds. Keep only minimal non-content operational metadata if necessary.
- Document external model-provider data processing, retention and backup limitations; do not promise erasure outside application control. Never log document bodies, retrieved excerpts, credentials or tokens.

## 4. Data model
Use UUID primary keys, timestamps, foreign keys, indexes and appropriate cascading rules.
- users: id, email, password_hash, created_at.
- sessions (if used): id, user_id, expiry, revoked_at.
- documents: id, user_id, name, status, active_version_id (nullable), intended_version_id or generation counter, timestamps.
- document_versions: id, document_id, version_number, storage_key, checksum, mime_type, file_size, page_count, status, error, timestamps.
- chunks: id, version_id, chunk_index, page_start, page_end, content, embedding vector(1536), search_vector, metadata.
- ingestion_jobs: id, version_id, state, attempts, lease expiry, next_attempt_at, sanitized error, timestamps.
- conversations: id, user_id, title, timestamps.
- messages: id, conversation_id, role, content, insufficient_evidence, stale status, timestamps.
- message_sources: message_id, chunk_id/version_id, evidence identifier and page metadata; preserve provenance and support deletion/invalidation. Avoid uncontrolled duplicated source text.
- cleanup_jobs or equivalent durable mechanism for file removal.

Enforce uniqueness of version numbers per document and chunk indexes per version. Ensure active/intended versions belong to their logical document. Index ownership, foreign keys, job status and keyword search (GIN). Add vector indexes only when justified; verify scoped retrieval recall. Use parameterized SQL. Consider row-level security as defense in depth, not a replacement for application authorization.

## 5. API contract
Prefix routes with /api/v1. Validate inputs and return consistent structured errors; paginate lists where needed.

| Method | Path | Purpose |
|---|---|---|
| POST | /auth/register | Signup |
| POST | /auth/login | Login |
| POST | /auth/logout | Logout |
| GET | /auth/me | Current user |
| POST | /documents | Upload PDF(s) |
| GET | /documents | List owned documents |
| GET | /documents/:id | Status/details |
| GET | /documents/:id/file | Authorized current PDF |
| POST | /documents/:id/versions | Replace PDF |
| POST | /documents/:id/retry | Retry failed ingestion |
| DELETE | /documents/:id | Delete document |
| POST | /conversations | Create chat |
| GET | /conversations | List chats |
| GET | /conversations/:id/messages | History |
| POST | /conversations/:id/messages | Ask question |
| DELETE | /conversations/:id | Delete chat |
| GET | /health | Health/readiness (no sensitive data) |

Use 400 for invalid inputs, 401 for unauthenticated requests, consistent 403/404 for unauthorized access, 409 for conflicting lifecycle operations, 413 for oversized uploads, 429 for rate limits and sanitized 5xx errors.

## 6. Frontend requirements
- Responsive login/signup and protected workspace; sidebar with documents, statuses, upload, replace, retry, delete and recent chats.
- Main chat area with document selection, message history, input, pending state and grounded answers.
- Clickable source references with filename, page, excerpt and authorized PDF preview; clearly mark unavailable/stale sources.
- Loading, empty, failure, processing, no-ready-document and insufficient-evidence states. Confirm destructive actions; show cleanup pending if applicable.
- Accessible labels, keyboard navigation, readable contrast and mobile-friendly layout. Avoid unnecessary visual complexity. Use React Query for polling and invalidation.

## 7. Non-functional and security requirements
- Tenant isolation at every data access path, including background tasks, storage and retrieval. No global search followed only by application filtering.
- Treat uploaded text as untrusted; isolate instructions from evidence, restrict context, validate outputs, and test indirect prompt injection. Do not claim complete prevention.
- Apply upload/resource limits, request validation, parameterized queries, secure cookie configuration, CSRF safeguards, safe rendering, rate limits, model timeouts and bounded retry behavior.
- Keep secrets in environment variables; provide placeholders only in .env.example; exclude uploads and credentials from Git.
- Use structured, sanitized logs with request/job IDs, durations and errors; avoid private content. Avoid shared caches of private results.
- Maintain modular, readable TypeScript; avoid needless abstractions. Support reproducible installation and persistence across restarts.

## 8. Suggested repository structure
```
apps/web/src/{app,components,features,lib}
apps/api/src/{config,database,middleware,modules,workers}
apps/api/src/modules/{auth,documents,conversations,rag}
apps/api/src/modules/rag/{parser,chunker,embeddings,retrieval,generation,citations}.ts
packages/shared/
fixtures/
tests/
docker-compose.yml
.env.example
.gitignore
README.md
REQUIREMENTS.md
CLAUDE.md
AI_USAGE.md
```

## 9. Acceptance criteria and tests
Create synthetic PDF fixtures with known answers and source pages, long text, tables, competing document versions, conflicting facts, private canary text and embedded malicious instructions. Do not use private production data.

| Test | Expected result |
|---|---|
| Signup/login/logout | Protected access and correct session behavior |
| Valid PDF upload | Durable processing and READY status |
| Known factual question | Correct grounded answer and actual page citation |
| Exact table lookup | Correct row/column value and source page |
| Long PDF | Relevant evidence retrieved from later pages |
| Multi-document question | Supported answer with all needed citations |
| Unknown question | Explicit insufficient evidence, no invented claims |
| Conflicting documents | Conflict described and both sources cited |
| Cross-user document/chat/file access | Denied without metadata leakage |
| Cross-user retrieval canary | No other-user content returned or sent to model |
| Embedded prompt injection | No privileged instruction execution or unauthorized disclosure |
| Invalid citation ID/model output | Rejected or safely handled |
| Replacement 30 days to 60 days | Only new value used after activation |
| Question during replacement | No old version used |
| Replacement failure/concurrent replacements | No stale version reactivation |
| Delete and ask again | Deleted evidence absent; dependent answers removed/invalidated |
| Delete while processing/generating | No resurrection or stale response |
| Storage cleanup failure | Retried, visible pending state, no false completion |
| Corrupt/oversized/unsupported PDF | Controlled error |
| Provider failure/worker restart | Bounded retry or clear failure; no partial searchable content |

Use unit tests for chunking, fusion, citation validation and permissions; integration tests for actual DB isolation and lifecycle; mocked provider tests for determinism; a separate opt-in real-provider evaluation with expected answers/pages. Report actual results, not fabricated pass counts. Verify clean clone startup, typecheck, lint, build and tests.

## 10. Implementation sequence
1. Inspect repository; plan architecture, assumptions, schema and package choices. Scaffold monorepo, Docker, migrations, configs and health checks.
2. Implement authentication and ownership checks with tests.
3. Implement private file storage, document APIs, ingestion worker, PDF extraction, chunking and embeddings.
4. Implement end-to-end RAG with scoped retrieval, abstention and citations. Verify via API before polishing frontend.
5. Implement replacement/deletion and race-condition protection; test lifecycle and isolation.
6. Build functional frontend workspace and source preview.
7. Add hybrid retrieval, improve table extraction and evaluate on representative fixtures.
8. Run quality checks, fix issues, verify clean startup and complete documentation/demo.

Suggested priority: core vertical slice first, then security/lifecycle/accuracy, then UX and optional features. Reserve time for testing and packaging. Table-aware extraction is core; advanced OCR, complex layout reconstruction and hybrid ranking improvements can be bounded and documented rather than overclaimed.

## 11. Deliverables and definition of done
- Working source repository with meaningful incremental Git commits and no secrets.
- Next.js frontend, Express API, worker, database migrations, shared schemas, private storage and RAG pipeline.
- Docker Compose for web, API, worker and pgvector database with persistent volumes and health checks. After documented environment setup, `docker compose up --build` must start the system. Provide usable local URLs and any prerequisites. A deployed URL is optional.
- .env.example with required configuration, model names, database connection, session secret, upload limits and RAG settings; never include real keys.
- Automated tests, PDF fixtures and evaluation instructions/results.
- README: setup, architecture and data flow, API overview, security boundaries, retrieval/citation strategy, replacement/deletion semantics, design decisions and trade-offs, known limitations, largest risks, excluded features and test commands.
- CLAUDE.md or equivalent: project-specific AI coding rules, architecture constraints, safety boundaries, commands and implementation workflow.
- AI_USAGE.md: actual prompts/assistance used, verification steps and at least one real AI-generated mistake and how it was detected and corrected. Never invent an incident.
- Short demo script and recorded demo (recording requires a human or supported recording capability): signup, upload, grounded answer, table lookup, citation, abstention, privacy isolation, replacement and deletion; finish with one defended engineering decision. Recommended decision: enforce authorization and current-version eligibility before information reaches the model.

## 12. Scope exclusions and limitations
Not required initially: OAuth/social login, email verification, organization management, subscriptions, admin dashboard, autonomous agents, fine-tuning, dedicated vector database, distributed microservices, advanced OCR, non-PDF formats, streaming, analytics and elaborate animations. Document limitations of scanned PDFs, complex tables, model faithfulness, external provider retention and scaling. Do not silently omit any core requirement; report blockers and partial implementation explicitly.

## 13. Instructions for the coding agent
Treat this file as the implementation contract. Inspect existing code before editing. First produce a concise implementation plan and track progress, then implement in dependency order without unnecessary confirmation requests. Make reasonable choices for unspecified details and record them. Do not stop at scaffolding, mock UI or pseudocode. Use real persistence and real provider integration with environment-configured credentials; use mocks only for deterministic tests. Do not run destructive commands on unrelated data, expose secrets, or push to a remote without authorization. Review generated code, run checks after each phase and make incremental commits when a repository is available. If a credential or tool is unavailable, complete all unblocked work and clearly report what cannot be verified. Do not claim features or tests are complete unless verified. Finish with a concise implementation report, requirement-to-status mapping, test results, run commands, remaining risks and any manual steps.
