#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { generateProject } from './generate.js';
import { forge } from './index.js';
import { ForgeRuntime, RUNTIME_VERSION, httpOptionsFromEnv, startHttp, startStdio } from './runtime/server.js';
import type { BuildOptions } from './tools.js';

const HELP = `mcp-forge ${RUNTIME_VERSION}: turn an OpenAPI 3.x / Swagger 2.0 spec into an MCP server

Usage:
  mcp-forge generate <spec> -o <dir> [options]   Generate a standalone Node MCP server project
  mcp-forge serve <spec> [options]               Run an MCP server for the spec directly (stdio)
  mcp-forge inspect <spec> [options]             Print the tools that would be generated

<spec> is a local .yaml/.yml/.json file or an http(s) URL.

Filter options (all commands):
  --include-tags <a,b>    Only operations with at least one of these tags
  --exclude-ops <x,y>     Skip operations by operationId or tool name (* wildcards allowed)
  --read-only             Only GET and HEAD operations
  --max-tools <n>         Warn when more than n tools are generated (default 40)
  --name <name>           Server/package name (default: <api-title>-mcp)
  --env-prefix <PREFIX>   Prefix for env vars (default: derived from the API title)

generate:
  -o, --out <dir>         Output directory (required)
  --force                 Overwrite files in a non-empty directory

serve:
  --base-url <url>        Override the API base URL (also: <PREFIX>_BASE_URL)
  --http <port>           Serve streamable HTTP on http://127.0.0.1:<port>/mcp instead of stdio
  --host <addr>           Bind address for --http (default 127.0.0.1)
  --allowed-hosts <a,b>   Extra hostnames accepted in Host/Origin headers (also MCP_FORGE_ALLOWED_HOSTS)
  --allow-remote          Allow a non-loopback --host; requires MCP_FORGE_HTTP_TOKEN (bearer token)

inspect:
  --json                  Print the full tool manifest as JSON

  -h, --help              Show help
  -v, --version           Show version
`;

function list(v: string | undefined): string[] | undefined {
  if (!v) return undefined;
  const items = v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length ? items : undefined;
}

export interface Output {
  write(chunk: string): unknown;
}

export async function main(argv: string[], out: Output = process.stdout, err: Output = process.stderr): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      out: { type: 'string', short: 'o' },
      'include-tags': { type: 'string' },
      'exclude-ops': { type: 'string' },
      'read-only': { type: 'boolean' },
      'max-tools': { type: 'string' },
      name: { type: 'string' },
      'env-prefix': { type: 'string' },
      force: { type: 'boolean' },
      'base-url': { type: 'string' },
      http: { type: 'string' },
      host: { type: 'string' },
      'allowed-hosts': { type: 'string' },
      'allow-remote': { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.version) {
    out.write(`${RUNTIME_VERSION}\n`);
    return 0;
  }
  const [command, spec] = positionals;
  if (values.help || !command) {
    out.write(HELP);
    return values.help ? 0 : 1;
  }
  if (!['generate', 'serve', 'inspect'].includes(command)) {
    err.write(`Unknown command "${command}"\n\n${HELP}`);
    return 1;
  }
  if (!spec) {
    err.write(`Missing <spec> argument\n`);
    return 1;
  }
  let maxTools: number | undefined;
  if (values['max-tools'] !== undefined) {
    maxTools = Number(values['max-tools']);
    if (!Number.isInteger(maxTools) || maxTools < 1) {
      err.write('--max-tools must be a positive integer\n');
      return 1;
    }
  }
  const options: BuildOptions = {
    includeTags: list(values['include-tags']),
    excludeOps: list(values['exclude-ops']),
    readOnly: values['read-only'] ?? false,
    maxTools,
    name: values.name,
    envPrefix: values['env-prefix'],
  };

  const { manifest, warnings, skipped } = await forge(spec, options);
  for (const w of warnings) err.write(`warning: ${w}\n`);

  if (command === 'inspect') {
    if (values.json) {
      out.write(JSON.stringify(manifest, null, 2) + '\n');
      return 0;
    }
    out.write(`${manifest.title} ${manifest.version}: ${manifest.tools.length} tools, base URL ${manifest.baseUrl || '(unset)'}\n`);
    for (const t of manifest.tools) out.write(`  ${t.name.padEnd(36)} ${t.http.method.toUpperCase().padEnd(7)} ${t.http.path}\n`);
    if (skipped.length) out.write(`Skipped ${skipped.length}:\n${skipped.map((s) => `  ${s}`).join('\n')}\n`);
    return 0;
  }

  if (command === 'generate') {
    if (!values.out) {
      err.write('generate needs -o <dir>\n');
      return 1;
    }
    const files = await generateProject(manifest, {
      outDir: values.out,
      force: values.force ?? false,
      warnings,
      specSource: spec,
    });
    out.write(`Generated ${manifest.tools.length} tools into ${resolve(values.out)}\n`);
    for (const f of files) out.write(`  ${f}\n`);
    out.write(`\nNext: cd ${values.out} && npm install && npm test\n`);
    return 0;
  }

  // serve: stdout is the protocol channel, so everything human-readable goes to stderr.
  const runtime = new ForgeRuntime(manifest, process.env, values['base-url'] ? { baseUrl: values['base-url'] } : {});
  if (values.http !== undefined) {
    const port = Number(values.http);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      err.write('--http needs a port number\n');
      return 1;
    }
    const fromEnv = httpOptionsFromEnv();
    const handle = await startHttp(runtime, {
      port,
      host: values.host,
      allowRemote: values['allow-remote'] ?? false,
      token: fromEnv.token,
      allowedHosts: [...(fromEnv.allowedHosts ?? []), ...(list(values['allowed-hosts']) ?? [])],
    });
    err.write(`mcp-forge: ${manifest.tools.length} tools on ${handle.url} (upstream ${runtime.config.baseUrl.origin})\n`);
  } else {
    startStdio(runtime);
    err.write(`mcp-forge: serving ${manifest.tools.length} tools over stdio (upstream ${runtime.config.baseUrl.origin})\n`);
  }
  return 0;
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (e: unknown) => {
      process.stderr.write(`mcp-forge: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exitCode = 1;
    },
  );
}
