# mcp-forge

**Turn an OpenAPI 3.x or Swagger 2.0 spec into a working MCP server: one command, one tool per operation.**

[![CI](https://github.com/anandprivate06/mcp-forge/actions/workflows/ci.yml/badge.svg)](https://github.com/anandprivate06/mcp-forge/actions/workflows/ci.yml)
License: Apache-2.0

## Why

Most HTTP APIs already have an OpenAPI description. Giving an AI assistant access to one through the [Model Context Protocol](https://modelcontextprotocol.io) usually means hand-writing a server: a tool per endpoint, JSON Schemas for the arguments, auth plumbing, timeouts. mcp-forge does that from the spec:

- **Generate** a standalone Node.js MCP server project you can read, test and commit, or
- **Serve** a spec directly for quick experiments.

The generated server is a small runtime plus a `tools.json` manifest. It doesn't call mcp-forge at run time and depends only on the official MCP TypeScript SDK (`@modelcontextprotocol/server` v2).

## Install

Requires Node.js 20 or later.

```sh
npm install -g mcp-forge     # or: npx mcp-forge ...
```

> The npm package name `mcp-forge` is `[to verify before publishing]`. Until it's published, clone this repo and run `npm install && npm run build && npm link`.

## 60-second quickstart

```sh
# 1. See which tools a spec produces
mcp-forge inspect https://petstore3.swagger.io/api/v3/openapi.json

# 2. Generate a server project (read-only operations only, for a safe start)
mcp-forge generate https://petstore3.swagger.io/api/v3/openapi.json -o ./petstore-mcp --read-only
cd petstore-mcp && npm install && npm test

# 3. Add it to your MCP client: paste the snippet from mcp-config.example.json, or for Claude Code:
claude mcp add petstore-mcp -e SWAGGER_PETSTORE_OPEN_API_3_0_BASE_URL=https://petstore3.swagger.io/api/v3 -- node "$PWD/src/index.js"
```

Or skip generation and serve the spec directly over stdio:

```sh
mcp-forge serve ./openapi.yaml --include-tags pets
```

The env var names come from the API title (`Swagger Petstore - OpenAPI 3.0` becomes `SWAGGER_PETSTORE_OPEN_API_3_0_*`). Set your own prefix with `--env-prefix`. The generated `.env.example` lists every variable.

## CLI reference

```
mcp-forge generate <spec> -o <dir> [options]   Generate a standalone Node MCP server project
mcp-forge serve <spec> [options]               Run an MCP server for the spec directly (stdio)
mcp-forge inspect <spec> [options]             Print the tools that would be generated
```

`<spec>` is a local `.yaml`, `.yml` or `.json` file, or an `http(s)` URL.

| Option | Commands | Description |
| --- | --- | --- |
| `--include-tags <a,b>` | all | Keep only operations that have at least one of these tags (case-insensitive) |
| `--exclude-ops <x,y>` | all | Drop operations by operationId or tool name; `*` wildcards allowed (`delete*`) |
| `--read-only` | all | Keep only `GET` and `HEAD` operations |
| `--max-tools <n>` | all | Warn when more than `n` tools are generated (default 40) |
| `--name <name>` | all | Server and package name (default `<api-title>-mcp`) |
| `--env-prefix <P>` | all | Prefix for env vars (default derived from the API title) |
| `-o, --out <dir>` | generate | Output directory |
| `--force` | generate | Write into a non-empty directory (overwrites generated files) |
| `--base-url <url>` | serve | Override the API base URL |
| `--http <port>` | serve | Serve streamable HTTP on `http://127.0.0.1:<port>/mcp` instead of stdio |
| `--host <addr>` | serve | Bind address for `--http` (default `127.0.0.1`) |
| `--allowed-hosts <a,b>` | serve | Extra hostnames accepted in `Host`/`Origin` headers |
| `--allow-remote` | serve | Allow a non-loopback `--host` (requires `MCP_FORGE_HTTP_TOKEN`) |
| `--json` | inspect | Print the full tool manifest as JSON |

Generated servers accept `--http`, `--host`, `--allowed-hosts` and `--allow-remote` too.

## How operations become tools

| Spec | MCP tool |
| --- | --- |
| `operationId` | Tool `name`, sanitised to `[A-Za-z0-9_-]` and at most 64 characters. Duplicates get `_2`, `_3`, ... No operationId: `<method>_<path segments>`, e.g. `get_users_id_posts`. |
| `summary`, `description` | `title` and `description` (the description ends with `HTTP: GET /path`). Deprecated operations are prefixed `[Deprecated]`. |
| path, query, header and cookie parameters | Top-level properties of `inputSchema`. A name clash between locations is renamed `<in>_<name>`, e.g. `query_id`. |
| `requestBody` (or a Swagger `body`/`formData` parameter) | The `body` property. |
| HTTP method | `annotations`: `readOnlyHint` for GET/HEAD/OPTIONS, `destructiveHint` for PUT/PATCH/DELETE, `idempotentHint` for GET/PUT/DELETE. `openWorldHint` is always true. |

Schemas are converted to self-contained JSON Schema:

- Local `$ref`s are inlined, including refs to parameters, request bodies and path items.
- An `allOf` made of object schemas is merged into one object. Any other `allOf` is kept as is.
- `oneOf`, `anyOf` and `not` are kept. A `discriminator` is dropped and mentioned in the description.
- OpenAPI 3.0 `nullable` becomes a type union with `"null"`. Boolean `exclusiveMinimum`/`exclusiveMaximum` become numeric. `example` becomes `examples`.
- `readOnly` properties are removed from request schemas, and from their `required` lists.
- A recursive schema is expanded once. Deeper levels accept any value and carry a note.
- Vendor extensions (`x-*`) and OpenAPI-only keywords (`xml`, `externalDocs`) are dropped.

Request bodies are sent as JSON (`application/json` or any `+json` type), `application/x-www-form-urlencoded`, `multipart/form-data` (text fields only) or `text/*`. Query parameters follow the OpenAPI `style`/`explode` rules (`form`, `deepObject`, `spaceDelimited`, `pipeDelimited`) and Swagger `collectionFormat`.

Everything the converter simplifies or skips is printed as a `warning:` and listed in the generated README under "Generation notes".

## Runtime behaviour and safety

| Concern | Behaviour | Configuration |
| --- | --- | --- |
| Auth | API key (header, query or cookie), HTTP bearer and HTTP basic. OAuth2/OpenID Connect schemes take an access token, which is sent as a bearer token. For each call the runtime uses the first security alternative whose credentials are all set. If none is set, the call goes out unauthenticated. | `<PREFIX>_<SCHEME>` (API key), `<PREFIX>_<SCHEME>_TOKEN`, `<PREFIX>_<SCHEME>_USERNAME` / `_PASSWORD` |
| Base URL allowlist | Requests only go to URLs under the configured base URL (same origin and path prefix). Path parameters are URL-encoded, and `.`/`..` values are rejected. Redirects are followed only inside the allowlist (at most 5). Base URLs with embedded credentials are rejected. | `<PREFIX>_BASE_URL` (defaults to the spec's first server) |
| Timeout | Each call is aborted after the timeout. Client cancellation is honoured too. | `<PREFIX>_TIMEOUT_MS` (default 30000) |
| Response cap | The body is read up to the cap and then cut off, with a notice telling the model to narrow the request. | `<PREFIX>_MAX_RESPONSE_BYTES` (default 100000) |
| Rate limit | A token bucket per server process. Calls over the limit fail fast with a "retry in N s" tool error. | `<PREFIX>_RATE_LIMIT_PER_MINUTE` (default 60) |
| Validation | Arguments are checked against the tool schema (types, required, enum, unknown properties) before any request is sent. | n/a |
| Errors | HTTP 4xx/5xx, timeouts and network errors come back as tool results with `isError: true`, so the model can see and react to them. | n/a |
| Logging | Off by default. When on, the runtime logs the method, path template, status and duration to stderr. It never logs headers, query values, bodies or credentials. | `<PREFIX>_LOG_REQUESTS=1` |

### HTTP transport security

stdio is the default and the safest transport: only the client that launched the server can talk to it. With `--http`, anyone who can reach the endpoint can call tools **with your API credentials**, so HTTP mode is locked down:

- It binds to `127.0.0.1` by default. A non-loopback bind such as `--host 0.0.0.0` is **refused** unless you pass `--allow-remote` **and** set `MCP_FORGE_HTTP_TOKEN` (at least 16 characters). Clients must then send `Authorization: Bearer <token>`, which is compared in constant time; anything else gets `401`. If you set the token on a loopback bind, it is enforced there too.
- The `Host` header is **always** validated, in every bind mode, to block DNS-rebinding attacks. The allowed names are `localhost`, `127.0.0.1`, `[::1]`, the bind address, and anything in `--allowed-hosts` / `MCP_FORGE_ALLOWED_HOSTS`. Other hosts get `403`.
- Browser requests that carry an `Origin` header must come from one of the same hosts, or they get `403`.
- There is no TLS. For remote access, put the server behind a TLS-terminating reverse proxy and add the proxy's hostname to `--allowed-hosts`.

## Data handling

mcp-forge sends no telemetry. The generator only reads the spec (from disk, or with one HTTP GET when you pass a URL). The runtime talks only to your MCP client and to the allowlisted API base URL. Tool arguments and API responses pass through in memory and are never stored. Credentials are read from env vars and never written to disk, logs or tool output. The generated `.env.example` holds placeholders only.

## Library API

```ts
import { forge, generateProject, ForgeRuntime, startStdio } from 'mcp-forge';

const { manifest, warnings } = await forge('./openapi.yaml', { readOnly: true });
await generateProject(manifest, { outDir: './out', warnings });
// or run it in-process:
startStdio(new ForgeRuntime(manifest, process.env));
```

Lower-level pieces are exported as well: `loadSpec`, `buildModel`, `buildManifest`, `convertSchema`, `buildRequest`, `validateArgs`, `startHttp` and `connectInMemory` (handy for tests with the SDK client).

## Examples

```sh
# Only the "issues" and "pulls" tags, nothing that deletes
mcp-forge generate ./github.yaml -o ./gh-mcp --include-tags issues,pulls --exclude-ops 'delete*'

# Swagger 2.0 spec with a custom env prefix
mcp-forge generate ./legacy-swagger.json -o ./legacy-mcp --env-prefix LEGACY

# Serve over local HTTP for an MCP inspector
mcp-forge serve ./openapi.yaml --http 3333

# Expose on the LAN (needs an explicit opt-in and a token)
MCP_FORGE_HTTP_TOKEN="$(openssl rand -hex 24)" mcp-forge serve ./openapi.yaml --http 3333 --host 0.0.0.0 --allow-remote --allowed-hosts mybox.lan
```

## Limitations

- **External `$ref`s** (to other files or URLs) are not resolved. Bundle the spec first, for example with `redocly bundle`.
- **File uploads and binary bodies** (`application/octet-stream`, `format: binary`, Swagger `type: file`) aren't supported. Binary request bodies are omitted, and file fields are exposed as plain strings.
- **OAuth2/OpenID Connect flows** aren't run. You supply an access token and refresh it yourself.
- **HTTP auth schemes other than basic and bearer** (for example digest) aren't supported, and operations that require them are sent without auth.
- **Only the first server** is used. Operation-level and path-level `servers` are ignored, and server variables use their defaults.
- **Responses** come back as text (status line, content type, body). There is no `outputSchema`/`structuredContent` yet, and binary responses are decoded as UTF-8.
- **Argument validation** is deliberately small: types, required, enum and unknown top-level properties. `oneOf`/`anyOf`, formats, patterns and bounds are left to the upstream API.
- **Swagger 2.0** `collectionFormat: tsv` is sent as CSV.
- **Callbacks, webhooks and links** are ignored.

## Roadmap

- `outputSchema` and `structuredContent` built from response schemas
- External `$ref` bundling
- File uploads via MCP resources or base64 arguments
- OAuth2 client-credentials flow with token refresh
- Optional flattening of request body properties into top-level arguments
- Per-tool overrides (rename, description, hide) from a config file
- Python runtime target

See [docs/good-first-issues.md](docs/good-first-issues.md) if you'd like to help.

## Development

```sh
npm install
npm run lint && npm run typecheck && npm test   # test builds first; the suite is offline
```

Tests use local fixture specs and a local mock HTTP server, and drive the servers through the official SDK client over the in-memory, stdio and streamable HTTP transports. No network access or API keys are needed.

## License

Apache-2.0. Copyright 2026 Anand Mishra.
