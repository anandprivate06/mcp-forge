# Good first issues

Each item below is a well-scoped starter task that someone could pick up without knowing the whole codebase. Comment on (or open) the matching GitHub issue before you start, so two people don't work on the same thing. Run `npm run lint && npm run typecheck && npm test` before opening a PR.

---

### 1. Support `collectionFormat: tsv` for Swagger 2.0

**Context:** Swagger 2.0 query arrays can use `tsv`. Today they're sent as CSV, with a warning.
**Acceptance criteria:** a `tsv` array is joined with `\t`; the warning goes away; a test in `test/runtime.test.ts` checks the encoded query string.
**Pointers:** `COLLECTION_STYLE` in `src/model.ts`; `DELIMITERS` and `serializeQuery` in `src/runtime/server.ts`.

### 2. `--version` should come from package.json

**Context:** `RUNTIME_VERSION` is hard-coded in `src/runtime/server.ts`, so it can drift from `package.json`.
**Acceptance criteria:** a test fails if the two differ, or the version is injected at build time. The runtime must stay self-contained, with no import of `package.json` from the runtime.
**Pointers:** `src/runtime/server.ts`, `src/cli.ts`, `test/generate.test.ts` (CLI tests).

### 3. Warn about operations with neither `summary` nor `description`

**Context:** tools without a description are harder for models to use correctly.
**Acceptance criteria:** `inspect` and `generate` print one warning listing the affected tool names (not one warning per tool); covered by a test in `test/tools.test.ts`.
**Pointers:** `describe()` and `buildManifest()` in `src/tools.ts`.

### 4. Add `--exclude-tags`

**Context:** `--include-tags` exists, but there is no way to drop a tag such as `admin`.
**Acceptance criteria:** the new flag drops operations that have any of the listed tags; it combines with `--include-tags` (exclude wins); it's documented in the README CLI table and `--help`; tests are added.
**Pointers:** `BuildOptions` and `buildManifest` in `src/tools.ts`; `src/cli.ts`.

### 5. Respect `minimum`/`maximum` and `minLength`/`maxLength` in argument validation

**Context:** `validateArgs` checks types, required, enum and unknown properties only, so bounds are left to the upstream API.
**Acceptance criteria:** violations produce clear messages like the existing ones; tests are in `test/runtime.test.ts`. Keep it dependency-free.
**Pointers:** `validateArgs` in `src/runtime/server.ts`.

### 6. Fixture: a spec that uses `$ref` path items and `components/requestBodies`

**Context:** both are supported, but only lightly tested.
**Acceptance criteria:** a new small fixture in `test/fixtures/` with assertions on the resulting tool schemas.
**Pointers:** `deref` in `src/schema.ts`; `buildOas3` in `src/model.ts`; `test/tools.test.ts`.

### 7. Print a summary table after `generate`

**Context:** `generate` lists the files it wrote but not which tools were skipped by filters.
**Acceptance criteria:** after the file list, print the number of skipped operations and their reasons, as `inspect` already does; update the CLI test.
**Pointers:** the `skipped` field of `BuildResult` in `src/tools.ts`; the `generate` branch in `src/cli.ts`.

### 8. Use the spec's `info.description` in the generated README

**Context:** the generated README only shows the title and version.
**Acceptance criteria:** the first paragraph of `info.description` (capped at about 500 characters, Markdown-safe) appears under the heading; a test checks it.
**Pointers:** `readme()` in `src/generate.ts`. The description is on `ApiModel` (`src/model.ts`) and needs to be carried into `Manifest`.

### 9. Honour `Retry-After` on 429 responses

**Context:** when the upstream API rate-limits us, the tool result shows the 429 but doesn't tell the model when to retry.
**Acceptance criteria:** for 429 and 503 responses with a `Retry-After` header, the tool error text includes "retry after N seconds"; tested with the mock server.
**Pointers:** `ForgeRuntime.callTool` in `src/runtime/server.ts`; `startMock` in `test/helpers.ts`.

### 10. Include warnings in `inspect --json` output

**Context:** CI pipelines may want warnings in machine-readable form.
**Acceptance criteria:** `inspect --json` output includes a `warnings` array alongside the manifest (or a documented separate flag); the README is updated; there is a test.
**Pointers:** the `inspect` branch in `src/cli.ts`.

### 11. Include the request-body content type in `inspect` output

**Context:** it helps to see at a glance which tools send form data or vendor JSON types.
**Acceptance criteria:** `inspect` shows the body content type (if any) per tool; the existing CLI test is updated.
**Pointers:** `src/cli.ts`, `ToolDefinition.http.body` in `src/runtime/server.ts`.

### 12. Document a recipe: wrapping a local development API

**Context:** a common use is pointing a generated server at `http://localhost:8080`.
**Acceptance criteria:** a short `docs/recipes/local-api.md` covering `--base-url` / `<PREFIX>_BASE_URL`, `--read-only`, and adding the server to an MCP client; linked from the README.
**Pointers:** `README.md`.

### 13. Reject `--include-tags` values that match no tag

**Context:** a typo in a tag silently produces zero tools, with only a generic warning.
**Acceptance criteria:** a warning names the unknown tags and lists the tags that do exist in the spec; tested.
**Pointers:** `buildManifest` in `src/tools.ts`; `NormOperation.tags` in `src/model.ts`.
