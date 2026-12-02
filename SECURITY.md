# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | Yes |

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Report them privately through GitHub's "Report a vulnerability" (Security Advisories) on this repository, or by contacting the maintainer at hello@vexlari.tech.

Include the affected version, a minimal spec or steps to reproduce, and the impact you expect. We aim to acknowledge reports within a few days. Timelines for a fix depend on severity.

## Threat model (summary)

A generated server holds API credentials and runs tool calls that an AI model chooses. mcp-forge's defences:

- **Credentials** are read from env vars only. They are never logged, written to generated files or returned in tool output. Error messages don't include request URLs, which can carry query-string API keys.
- **Base URL allowlist.** Requests can only go below the configured base URL. Path parameters are encoded, `..` segments are rejected and redirects off the allowlist are not followed.
- **Header injection.** Header parameter values containing CR/LF or other control characters are rejected.
- **Resource limits.** There is a per-call timeout, a response size cap and a per-process rate limit.
- **HTTP transport.** It binds to loopback by default and always validates the `Host` header (DNS rebinding) and the browser `Origin`. Non-loopback binds need `--allow-remote` plus a bearer token (`MCP_FORGE_HTTP_TOKEN`, compared in constant time). There is no TLS, so use a reverse proxy for remote access.
- **Untrusted specs.** Only local `$ref`s are followed, spec size is capped at 20 MB and YAML alias expansion is limited. Treat a spec like code: tool descriptions come from the spec and are shown to the model.

Out of scope: the security of the upstream API itself, and what an MCP client or model decides to do with tool output.
