# Contributing to mcp-forge

Thanks for helping! Bug reports, fixture specs that break the converter, docs fixes and code are all welcome.

## Getting started

```sh
git clone https://github.com/anandprivate06/mcp-forge.git
cd mcp-forge
npm install
npm run lint && npm run typecheck && npm test
```

Node.js 20 or later is required. The test suite is fully offline: it uses fixture specs in `test/fixtures/` and a local mock HTTP server.

New here? [docs/good-first-issues.md](docs/good-first-issues.md) has scoped starter tasks.

## Project layout

| Path | What it does |
| --- | --- |
| `src/load.ts` | Reads a spec from a file or URL and parses YAML/JSON |
| `src/schema.ts` | `$ref` resolution and OpenAPI Schema → JSON Schema conversion |
| `src/model.ts` | Normalises OpenAPI 3.x and Swagger 2.0 into one operation model |
| `src/tools.ts` | Turns operations into MCP tool definitions (names, schemas, filters) |
| `src/generate.ts` | Writes the generated project |
| `src/cli.ts` | The `mcp-forge` command |
| `src/runtime/server.ts` | The MCP server runtime. **It must stay self-contained** (only the MCP SDK and Node built-ins) because its compiled output is copied into generated projects. |

## Making a change

1. Open an issue first for anything bigger than a small fix, so we can agree on the approach.
2. Add or update tests. If a real-world spec misbehaves, reduce it to a minimal fixture under `test/fixtures/`.
3. Run `npm run lint && npm run typecheck && npm test` before pushing.
4. Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
5. Update `CHANGELOG.md` under "Unreleased" for user-visible changes.

## Guidelines

- Keep runtime dependencies minimal. The generated project depends only on `@modelcontextprotocol/server`.
- Never log or echo secrets, query strings or request bodies.
- Every spec feature mcp-forge can't handle should produce a clear warning, not a silent drop.
- Tests must not touch the network.

## Code of Conduct

This project follows the [Contributor Covenant 2.1](CODE_OF_CONDUCT.md).
