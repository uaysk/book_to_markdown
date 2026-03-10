# Project Notes

## Git Recovery
- This directory is now a git repository.
- Current branch: `master`
- Known recovery points:
  - `f82ce37` `chore: snapshot current state before shadcn migration`
  - `dd56af2` `feat(web): migrate frontend to shadcn ui`
- Fast rollback examples:
  - pre-shadcn state: `git checkout f82ce37`
  - current shadcn state: `git checkout dd56af2`

## Frontend Architecture
- `apps/web` is now shadcn/ui-based.
- Shared shadcn primitives were moved into a real workspace package:
  - `packages/ui`
- shadcn CLI was initialized against `apps/web`, not repo root.
  - Root monorepo detection failed.
  - Working initialization path was `npx shadcn@latest init -c apps/web -t next -y -d --force`.
- If more shadcn components are needed, use:
  - `npx shadcn@latest add <component> -c apps/web -y`
- Current shared UI package layout:
  - `packages/ui/components/ui/*`
  - `packages/ui/lib/utils.ts`
  - `packages/ui/styles/globals.css`
- Important note:
  - running `shadcn add` with the current alias config may incorrectly generate files under `apps/web/@book2md/ui/...`
  - if that happens, move the generated files into `packages/ui/components/ui/*` manually
- App-level UI helpers added in:
  - `apps/web/app/components/app-shell.tsx`
  - `apps/web/app/components/progress-row.tsx`
  - `apps/web/app/components/status-badge.tsx`
  - `apps/web/app/components/markdown-renderer.tsx`
  - `apps/web/app/components/confirm-dialog.tsx`

## UI Package Exports
- `@book2md/ui` now has a root export surface via `packages/ui/index.ts`.
- Prefer imports like:
  - `import { Button, Card, Input, cn, toast, Toaster } from '@book2md/ui'`
- New package entrypoints:
  - `@book2md/ui`
  - `@book2md/ui/components`
  - `@book2md/ui/styles`
  - `@book2md/ui/utils`
- Avoid adding new imports from:
  - `@book2md/ui/components/ui/*`
  - `@book2md/ui/lib/utils`
  unless a temporary compatibility path is strictly needed.

## Frontend Setup Details
- `apps/web` uses Tailwind v4 + shadcn CSS variables.
- Important config files:
  - `apps/web/components.json`
  - `apps/web/postcss.config.mjs`
  - `apps/web/tsconfig.json`
  - `apps/web/app/globals.css`
  - `apps/web/app/layout.tsx`
- Import alias is configured as `@/* -> apps/web/*`.
- Shared package imports are used via:
  - `@book2md/ui/components/ui/...`
  - `@book2md/ui/lib/utils`
  - `@book2md/ui/styles/globals.css`
- `layout.tsx` forces dark theme with `<html className="dark">`.
- Font variables were renamed to avoid colliding with shadcn theme tokens:
  - display font: `--font-display`
  - code font: `--font-code`
- Legacy global `.card`, `.row`, `.secondary` style assumptions should not be reintroduced.
  - New work should prefer shadcn components + Tailwind utility classes.
- `apps/web/next.config.ts` includes:
  - `transpilePackages: ['@book2md/ui']`
  - `webpackBuildWorker: false`
- `apps/web` no longer carries a local `shadcn` devDependency.
  - Use `npx shadcn@latest ...` when adding components.
  - Do not reintroduce `@import "shadcn/tailwind.css"` in shared CSS; `packages/ui/styles/globals.css` is self-contained.

## Verified Frontend Pages
- Reworked pages:
  - `apps/web/app/login/page.tsx`
  - `apps/web/app/books/page.tsx`
  - `apps/web/app/books/[id]/page.tsx`
  - `apps/web/app/books/[id]/chapters/[chapterOrder]/page.tsx`
  - `apps/web/app/admin/settings/page.tsx`
- Local build verified with:
  - `npm run build -w @book2md/web`
- Full container rebuild verified with:
  - `docker compose up --build -d`
- Browser-verified screenshots from the latest run:
  - `/tmp/books-page-verified.png`
  - `/tmp/books-delete-dialog-verified.png`
  - `/tmp/book-detail-verified.png`
  - `/tmp/book-detail-queue-sheet-verified.png`
  - `/tmp/admin-settings-verified.png`

## Browserless / UI Verification
- Browserless Chrome was previously verified working.
- Browserless CDP endpoint used successfully:
  - `http://172.30.1.14:3002`
- From browserless container, app should be accessed through:
  - `http://172.30.1.1:3000`
- Do not use `localhost:3000` from browserless container.
- The Codex MCP config had been updated earlier to use the browserless endpoint, but a fresh session may be required for MCP server list refresh.

## Auth / Seed Defaults
- `scripts/seed.ts` no longer creates a default admin account.
- First-user bootstrap is now explicit:
  - `GET /auth/bootstrap-status`
  - if `bootstrapRequired === true`, the login page switches to first-admin registration mode
  - the first successful `POST /auth/register` user is created as `ADMIN`
  - during that first-admin registration, existing orphan books (`ownerId = null`) are reassigned to the new admin automatically
- Login page UI behavior:
  - no users -> `최초 관리자 생성` screen
  - users exist -> normal login/register tabs
- JWT validation now checks the current user row in the database.
  - deleting users invalidates existing access tokens immediately on the next authenticated request

## OCR / LLM Request Serialization
- Model requests are intentionally serialized globally across API and worker.
- Relevant lock services:
  - `apps/api/src/system/model-request-lock.service.ts`
  - `apps/worker/src/model/model-request-lock.service.ts`
- OCR, embedding, model listing/probe, and API-side LLM repair/restructure calls all route through those locks.
- This is a deliberate throughput tradeoff to protect fragile OCR/VLM backends.

## Worker Recovery / Health
- `apps/worker` now writes a periodic worker heartbeat to `system_settings.key = 'worker_heartbeat'`.
- API health endpoint:
  - `GET /system/health`
  - includes:
    - database health
    - BullMQ queue counts
    - worker heartbeat freshness
- `UploadWorkerService` now performs stale job recovery:
  - on startup
  - every 30 seconds
- Recovery logic marks orphaned `PENDING`/`PROCESSING` jobs as `FAILED` when they are no longer present in BullMQ active/waiting/delayed sets and are older than the cutoff.
- Recovery event type:
  - `JOB_RECOVERED_STALE`
- Recovery error codes:
  - `WORKER_RECOVERY_STALE`
  - `QUEUE_RECOVERY_STALE`
- This was added because DB outages can leave jobs visually stuck in `PROCESSING` even after the worker has crashed.

## Model Discovery / Probe Behavior
- `/system/models/openai` returns the full OpenAI-compatible model list.
- VLM probing is manual, not automatic.
- Admin probe endpoint:
  - `POST /admin/system/models/probe-vlm`
- Admin page behavior:
  - model list is shown first
  - `VLM 모델` label appears only after probe results are cached
- Default OCR model resolution is handled by `SystemService.resolveDefaultOcrModel()`.

## OCR Prompt / Rendering Notes
- OCR prompt in worker was strengthened to reduce:
  - wrapping whole pages in code fences
  - malformed LaTeX delimiters
  - false heading promotion for examples/exercises/notes
- OCR worker prompt location:
  - `apps/worker/src/model/ocr-client.service.ts`
- Markdown reader uses KaTeX via:
  - `react-markdown`
  - `remark-math`
  - `rehype-katex`
- Markdown renderer file:
  - `apps/web/app/components/markdown-renderer.tsx`
- Renderer still includes normalization for OCR oddities such as fenced markdown and bare LaTeX environments.

## LLM Post-processing Features
- Book detail page supports three separate manual actions:
  - `LLM 수식/Markdown 복구 실행`
  - `LaTeX 복구 이전으로 되돌리기`
  - `LLM 구조 정리 실행`
- These are manual by design; they do not run automatically.
- API endpoints:
  - `POST /books/:id/repair-markdown`
  - `POST /books/:id/restore-markdown-repair`
  - `POST /books/:id/restructure`
- Book detail payload now includes:
  - `llmTasks.repair`
  - `llmTasks.restore`
  - `llmTasks.restructure`
  - `repairRollbackAvailable`
- The frontend polls `/books/:id` and uses those fields to render progress bars.

## LLM Repair Behavior
- Active repair path is no longer the old segment-batch repair.
- Current active path:
  - local `normalizeMarkdownForRepair()`
  - KaTeX validation
  - only validation-failed pages are sent to the LLM
  - one LLM request handles one page at a time
  - LLM is instructed to fix LaTeX/markdown syntax only, not rewrite content
- The old segment extraction helpers still exist in `apps/api/src/books/books.service.ts`, but they are not the active repair path anymore.
- Repair currently streams page output and stores per-page progress via:
  - `LLM_REPAIR_STATUS`
  - `LLM_REPAIR_PAGE_STATUS`
- The repair UI reads page-level progress from:
  - `GET /books/:id/repair-pages`
- Repair stop is supported:
  - `POST /books/:id/repair-markdown/stop`
- API-side repair requests are abort-aware even while waiting on the global model lock.
- Important current helper concepts:
  - `normalizeMarkdownForRepair()`
  - `validateMarkdownMathRenderability()`
  - `repairWholePageMarkdownWithLlm()`
  - `callOcrModelStreaming()`
- Recent normalization rules were added specifically for OCR breakage patterns:
  - nested `$...$` inside display math
  - `align` / `align*` / `gather` / `gather*` normalization
  - prose accidentally wrapped in `$$ ... $$`
  - split aligned blocks that leave orphan `\end{aligned}`
  - dangling single-dollar lines around display blocks
- When debugging repeated repair failures, inspect recent `LLM_REPAIR_PAGE_STATUS` rows first; common remaining failures have been:
  - `Expected 'EOF', got '\\end'`
  - `Expected 'EOF', got '&'`
  - `display math 밖에 raw LaTeX 정렬식이 남아 있습니다.`

## Job Event Safety
- Large `streamText` payloads from repair can destabilize Prisma JSON decoding when read back through normal Prisma JSON fields.
- `BooksService` now sanitizes job-event payload strings before insert:
  - strips NUL/control characters
  - drops unpaired UTF-16 surrogates
- `BooksService` also uses safe raw SQL readers for some repair/status event reads:
  - reads `payload::text`
  - parses JSON in userland
  - skips malformed rows instead of crashing the API
- This was added after API crashes of the form:
  - `SyntaxError ... is not valid JSON`
  - followed by web-side `EAI_AGAIN api`

## Repair Rollback Behavior
- Before applying a real markdown repair change, API stores a snapshot of original page texts in S3.
- Snapshot event type:
  - `MARKDOWN_REPAIR_SNAPSHOT_CREATED`
- Restore completion event type:
  - `MARKDOWN_RESTORE_COMPLETED`
- LLM/restore progress events are stored as job events:
  - `LLM_REPAIR_STATUS`
  - `LLM_RESTORE_STATUS`
  - `LLM_STRUCTURE_STATUS`
- Snapshot storage path pattern:
  - `book/{bookId}/repair-backups/{sourceJobId}/{timestamp}.json`
- The restore button is disabled unless `repairRollbackAvailable === true`.
- That means a prior repair must have actually produced a stored snapshot.

## Structure Rebuild Behavior
- Structure rebuild is asynchronous and progress-backed.
- It does not automatically run markdown repair.
- Current flow is roughly:
  - load completed OCR pages
  - extract draft outline with LLM
  - resolve real start pages with LLM
  - build structured book documents
  - persist page/chapter/full markdown
- This is triggered only from the manual UI button or endpoint above.

## Current Storage / Chapter Model Notes
- Chapters are stored as page-level markdown inside chapter directories.
- Current pattern:
  - body pages: `book/{bookId}/chapters/{major}/{sub}/page-0001.md`
  - body chapter index: `book/{bookId}/chapters/{major}/{sub}/index.md`
  - front matter pages: `book/{bookId}/front-matter/{order}-{slug}/page-0001.md`
  - front matter index: `book/{bookId}/front-matter/{order}-{slug}/index.md`
- Chapter reader renders page-by-page when page markdown exists.
- Worker OCR pipeline no longer uses heading-only fallback for chapter structure.
  - It now requires an early TOC parse from the initial OCR pages.
  - If TOC pages cannot be found or no chapter outline can be parsed from TOC, the upload job fails with `TOC_NOT_FOUND`.
  - Worker preflights the first `<=20` OCR pages for TOC before processing the remaining pages.
  - Body storage still uses `major/sub/page-xxxx.md`, and `index.md` is kept only as an aggregated compatibility artifact for the existing UI/search flow.

## Book Ownership Notes
- `Book.ownerId` is now nullable.
- Reason:
  - deleting all users should not delete books/jobs/documents.
- Current behavior:
  - deleting users sets existing books to orphaned ownership (`ownerId = null`)
  - admins can still see/manage orphaned books
  - non-admin users only see books where `ownerId === user.sub`

## Job / Queue UI Notes
- Book detail page includes:
  - upload progress
  - OCR job list
  - per-job controls: pause, cancel, restart, delete
  - shadcn `Sheet`-based real-time OCR queue
- Destructive and confirmable actions now use `ConfirmDialog` instead of `window.confirm`.
- Immediate user feedback now uses `sonner` toast notifications across login, books list, book detail, and admin settings.
- Job queue panel polls page data at a faster interval than the main book detail poll.
- Queue images are loaded through authenticated blob fetch, not direct unauthenticated `<img src>`.
- Resume semantics:
  - `PAUSED` job + `restart` action now means true resume on the same `BookUploadJob`
  - no new job row is created for paused resumes
  - worker reuses existing completed `BookPage` rows and continues remaining pages
- The OCR queue sheet is intentionally collapsed by default:
  - page cards show status first
  - image/output are opt-in expands
  - bulk expand/collapse controls exist for image/output
- Repair progress has its own page-level sheet and is separate from the OCR queue.
- The current repair UI shows live streamed preview text from the active LLM page repair request.
  - `FAILED` / `CANCELED` / `COMPLETED` / `PARTIAL_SUCCESS` restart still creates a new job row

## Frontend Styling / Layout Fixes
- `packages/ui/styles/globals.css` must include Tailwind `@source` entries for shared UI components and the web app.
  - Current required entries:
    - `@source "../components";`
    - `@source "../../apps/web/app";`
    - `@source "../../apps/web/lib";`
- Without those `@source` directives, shared shadcn classes from `packages/ui` may silently disappear in production builds.
- Shared button color contrast is now reinforced in plain CSS via `[data-slot="button"][data-variant=...]` selectors.
  - This avoids bright-background / white-text regressions on `Button asChild` links after production builds.
- Layout clipping fix:
  - `AppShell` uses `min-h-dvh` instead of `min-h-screen`.
  - `html` and `body` both explicitly set vertical scrolling and hidden horizontal overflow.
  - `body` also resets `margin: 0` and uses `min-height: 100dvh`.
- Keep Docker base images on current Node 22 unless there is a verified blocker.
- Current Docker stabilization detail:
  - builder images run `npm install -g npm@11.11.0` before workspace install to avoid lockfile/segfault issues seen with the default npm in this environment.


## Docker / npm Stability Notes
- Workspace installs are now expected to use `npm ci` in Docker builders.
- `package-lock.json` was freshly regenerated after removing stale `node_modules` and the previous lockfile.
- `apps/api` and `apps/worker` Docker images were moved from `node:22-alpine` to `node:22-slim`.
  - Reason: fresh installs on alpine were intermittently crashing during `prisma generate`.
- `openssl` is explicitly installed in api/worker builder and runner stages.
  - Reason: Prisma emitted OpenSSL detection warnings on slim without it.
- Current builder stabilization for `node:22-slim`:
  - keep Node image version on `node:22-slim`
  - set builder env:
    - `PRISMA_CLI_QUERY_ENGINE_TYPE=binary`
    - `PRISMA_CLIENT_ENGINE_TYPE=binary`
    - `PRISMA_GENERATE_SKIP_AUTOINSTALL=1`
  - wrap `npm run prisma:generate` in retry loops
  - wrap `npm run build -w @book2md/api` / `@book2md/worker` in retry loops
- This was added because Docker builder-only `SIGSEGV (exit 139)` was still happening in:
  - `prisma generate`
  - `tsc`
  while local builds were succeeding.
- After those changes, `docker compose build api worker` succeeded again without changing the image version.
- `apps/api/Dockerfile` and `apps/worker/Dockerfile` must build app dist inside Docker.
  - both now run:
    - `npm run build -w @book2md/api`
    - `npm run build -w @book2md/worker`
  - without this, containers can run stale local `dist` output even when source files changed.
- Image-size optimization now depends on keeping service-specific runtime stages.
  - `apps/api` and `apps/worker` use a separate `prod-deps` stage with:
    - `npm ci --omit=dev --workspace ... --include-workspace-root=false`
  - Do not revert runner stages to copying the builder's full workspace `node_modules`.
  - That older pattern inflated each runtime image by roughly `800MB+` because web/Next dependencies leaked into api/worker images.
- Current api/worker runtime copy rules:
  - copy filtered root `node_modules` from `prod-deps`
  - copy built package outputs only:
    - `packages/database/dist`
    - `packages/shared/dist`
  - `apps/api/node_modules` is still copied because api currently has nested runtime deps there
  - `apps/worker/node_modules` is not currently needed in the runtime image
- Web image optimization rules:
  - `apps/web/next.config.ts` must keep:
    - `output: 'standalone'`
    - `outputFileTracingRoot`
    - `transpilePackages: ['@book2md/shared', '@book2md/ui']`
  - `apps/web/Dockerfile` runner should copy only:
    - `.next/standalone`
    - `.next/static`
    - `public`
  - Do not reintroduce full root `node_modules` or full `.next` copies into the web runner image.
- Shared-package build rule for Docker:
  - because `.dockerignore` now excludes `dist`, Docker builders must build `@book2md/shared` inside the container before building `api`, `worker`, or `web`
  - do not rely on host-side `packages/shared/dist` being present in build context
- `.dockerignore` should continue excluding generated build artifacts such as:
  - `**/dist`
  - `**/.next`
  - `**/coverage`
  - `**/.turbo`
  - `**/.cache`
  - `**/*.tsbuildinfo`
- Last verified image-size pass:
  - `docker compose build api worker web`
  - resulting images were approximately:
    - `book_to_markdown-web:latest` `303MB`
    - `book_to_markdown-api:latest` `525MB`
    - `book_to_markdown-worker:latest` `490MB`

## Build / Runtime Commands Used Repeatedly
- Frontend build:
  - `npm run build -w @book2md/web`
- API build:
  - `npm run build -w @book2md/api`
- Worker build:
  - `npm run build -w @book2md/worker`
- Full stack container refresh:
  - `docker compose up --build -d api worker web`
  - `docker compose up --build -d`
- Web-only refresh:
  - `docker compose up --build -d web`

## Dependency / Warning Cleanup
- Direct `aws-sdk` v2 usage was removed.
  - S3 clients now use `@aws-sdk/client-s3` in:
    - `apps/api/src/storage/s3.service.ts`
    - `apps/worker/src/storage/s3.service.ts`
    - `scripts/reset-external-data.ts`
- Direct `multer@1` dependency was removed from `apps/api`.
  - Nest still brings `multer@2` transitively via `@nestjs/platform-express`.
- Direct `openai` dependencies were removed from `apps/api` and `apps/worker`.
  - Current code paths use `fetch`, not the SDK.
- `apps/web` `next` version was raised to `15.5.12` to clear known security advisories from the older `15.2.0`.
- A clean `npm install` now yields:
  - `found 0 vulnerabilities`
- Useful recheck commands:
  - `npm ls aws-sdk multer next node-domexception querystring openai shadcn --all || true`
  - `npm audit --omit=dev --json || true`

## Cautions
- `apps/web/node_modules` exists locally; do not assume frontend dependency state is pristine.
- The project contains generated verification screenshots in the repo root from earlier work.
- `docker compose up --build` also rebuilds `api` because the web image shares workspace install context.
- Docker workspace install now requires these manifests to be copied before `npm install`:
  - `package.json`
  - `package-lock.json`
  - `packages/ui/package.json`
- Web Docker image currently uses `node:22-slim`.
  - `node:22-alpine` caused `next build` to crash with `SIGSEGV` during static page generation.
- Do not assume every runtime image needs app-local `apps/*/node_modules`.
  - `apps/api` currently still copies `apps/api/node_modules`
  - `apps/worker` currently does not
  - if runtime failures appear after future dependency changes, inspect the service-specific runtime tree before reintroducing broad copies
- If browser snapshots appear blank on authenticated pages, first verify login state and then inspect accessibility snapshot rather than relying on plain text matching alone.
