# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-01

### Added

- `mcp-forge generate <spec> -o <dir>` generates a standalone Node.js MCP server project: runtime, `tools.json`, README, `.env.example`, MCP client config snippet and smoke tests.
- `mcp-forge serve <spec>` serves a spec directly over stdio, or over streamable HTTP with `--http`.
- `mcp-forge inspect <spec>` lists the generated tools, with a `--json` option.
- OpenAPI 3.0, 3.1 and Swagger 2.0 input from local files or http(s) URLs, in YAML or JSON.
- One tool per operation: sanitised and deduplicated names, descriptions, tool annotations, and JSON Schema inputs built from path, query, header and cookie parameters plus the request body. Local `$ref`s are inlined, object `allOf`s are merged, `oneOf`/`anyOf` are kept and recursion is cut.
- Filters: `--include-tags`, `--exclude-ops` (with wildcards), `--read-only`, plus a warning when the tool count exceeds `--max-tools`.
- Auth via env vars: API key (header, query or cookie), bearer, basic, and an OAuth2/OIDC access token sent as bearer.
- Safety: per-call timeout, response size cap with a truncation notice, base URL allowlist (including redirects), rate limiting and argument validation.
- HTTP transport hardening: loopback bind by default, `Host` and `Origin` validation in every mode, and `--allow-remote` with a required bearer token (`MCP_FORGE_HTTP_TOKEN`).
- Built on the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`), supporting both the 2025 and the 2026-07-28 protocol eras.
