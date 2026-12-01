/**
 * mcp-forge runtime.
 *
 * This file is deliberately self-contained: it only imports the MCP server SDK
 * and Node built-ins. `mcp-forge generate` copies its compiled output verbatim
 * into every generated project, and `mcp-forge serve` imports it directly.
 */
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Server, createMcpHandler, InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

export const RUNTIME_VERSION = '0.1.0';

// ---------------------------------------------------------------------------
// Manifest types (the contract between the generator and the runtime)
// ---------------------------------------------------------------------------

export type JsonSchema = { [key: string]: unknown };

export type ParamLocation = 'path' | 'query' | 'header' | 'cookie';

export interface ParamBinding {
  /** Argument name in the tool's inputSchema. */
  arg: string;
  /** Original parameter name sent on the wire. */
  name: string;
  in: ParamLocation;
  required: boolean;
  /** OpenAPI style (form, simple, deepObject, spaceDelimited, pipeDelimited). */
  style?: string;
  explode?: boolean;
  /** Parameter declared with `content` (not `schema`): send JSON-encoded. */
  json?: boolean;
}

export interface BodyBinding {
  arg: string;
  contentType: string;
  required: boolean;
}

export interface HttpBinding {
  method: string;
  path: string;
  params: ParamBinding[];
  body?: BodyBinding;
  /** Alternatives (OR) of requirements (AND of scheme names). Empty array = no auth. */
  security: string[][];
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: ToolAnnotations;
  http: HttpBinding;
  /** Original operationId, if the spec had one. */
  operationId?: string;
}

export type SecurityScheme =
  | { type: 'apiKey'; in: 'header' | 'query' | 'cookie'; name: string; env: { value: string } }
  | { type: 'bearer'; env: { token: string } }
  | { type: 'basic'; env: { username: string; password: string } };

export interface Manifest {
  forgeVersion: string;
  name: string;
  title: string;
  version: string;
  envPrefix: string;
  /** Base URL from the spec. May be empty or relative; `<PREFIX>_BASE_URL` overrides. */
  baseUrl: string;
  securitySchemes: Record<string, SecurityScheme>;
  tools: ToolDefinition[];
}

// ---------------------------------------------------------------------------
// Runtime configuration
// ---------------------------------------------------------------------------

export interface RuntimeConfig {
  baseUrl: URL;
  timeoutMs: number;
  maxResponseBytes: number;
  rateLimitPerMinute: number;
  logRequests: boolean;
  /** Credentials keyed by env var name. Never logged. */
  credentials: Record<string, string>;
}

export interface RuntimeOverrides {
  baseUrl?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  rateLimitPerMinute?: number;
  logRequests?: boolean;
  fetch?: typeof fetch;
}

export const DEFAULTS = {
  timeoutMs: 30_000,
  maxResponseBytes: 100_000,
  rateLimitPerMinute: 60,
} as const;

export function envNames(prefix: string): {
  baseUrl: string;
  timeoutMs: string;
  maxResponseBytes: string;
  rateLimit: string;
  log: string;
} {
  return {
    baseUrl: `${prefix}_BASE_URL`,
    timeoutMs: `${prefix}_TIMEOUT_MS`,
    maxResponseBytes: `${prefix}_MAX_RESPONSE_BYTES`,
    rateLimit: `${prefix}_RATE_LIMIT_PER_MINUTE`,
    log: `${prefix}_LOG_REQUESTS`,
  };
}

function positiveInt(raw: string | undefined, fallback: number, label: string): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} must be a positive number, got "${raw}"`);
  return Math.floor(n);
}

export function resolveConfig(
  manifest: Manifest,
  env: Record<string, string | undefined> = process.env,
  overrides: RuntimeOverrides = {},
): RuntimeConfig {
  const names = envNames(manifest.envPrefix);
  const rawBase = overrides.baseUrl ?? env[names.baseUrl] ?? manifest.baseUrl;
  if (!rawBase) {
    throw new Error(`No base URL: the spec has no absolute server URL. Set ${names.baseUrl}.`);
  }
  let baseUrl: URL;
  try {
    baseUrl = new URL(rawBase);
  } catch {
    throw new Error(`Base URL "${rawBase}" is not an absolute URL. Set ${names.baseUrl} to e.g. https://api.example.com/v1`);
  }
  if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
    throw new Error(`Base URL must use http or https, got ${baseUrl.protocol}`);
  }
  if (baseUrl.username || baseUrl.password) {
    throw new Error('Base URL must not contain credentials; use the auth env vars instead.');
  }
  baseUrl.search = '';
  baseUrl.hash = '';
  const credentials: Record<string, string> = {};
  for (const scheme of Object.values(manifest.securitySchemes)) {
    for (const varName of Object.values(scheme.env)) {
      const v = env[varName];
      if (v !== undefined && v !== '') credentials[varName] = v;
    }
  }
  return {
    baseUrl,
    timeoutMs: overrides.timeoutMs ?? positiveInt(env[names.timeoutMs], DEFAULTS.timeoutMs, names.timeoutMs),
    maxResponseBytes:
      overrides.maxResponseBytes ??
      positiveInt(env[names.maxResponseBytes], DEFAULTS.maxResponseBytes, names.maxResponseBytes),
    rateLimitPerMinute:
      overrides.rateLimitPerMinute ?? positiveInt(env[names.rateLimit], DEFAULTS.rateLimitPerMinute, names.rateLimit),
    logRequests: overrides.logRequests ?? (env[names.log] === '1' || env[names.log] === 'true'),
    credentials,
  };
}

// ---------------------------------------------------------------------------
// Rate limiting (token bucket, process-wide)
// ---------------------------------------------------------------------------

export class RateLimiter {
  private tokens: number;
  private last: number;
  constructor(
    private readonly perMinute: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = perMinute;
    this.last = now();
  }
  /** Returns 0 when a token was taken, otherwise milliseconds until one is available. */
  take(): number {
    const t = this.now();
    const refill = ((t - this.last) / 60_000) * this.perMinute;
    this.tokens = Math.min(this.perMinute, this.tokens + refill);
    this.last = t;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    return Math.ceil(((1 - this.tokens) / this.perMinute) * 60_000);
  }
}

// ---------------------------------------------------------------------------
// Minimal argument validation (types, required, enum, additionalProperties)
// ---------------------------------------------------------------------------

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function typeMatches(expected: string, actual: string): boolean {
  return expected === actual || (expected === 'number' && actual === 'integer');
}

export function validateArgs(schema: JsonSchema, value: unknown, path = 'arguments', errors: string[] = []): string[] {
  if (errors.length >= 10) return errors;
  const t = schema['type'];
  if (t !== undefined) {
    const types = Array.isArray(t) ? (t as string[]) : [t as string];
    const actual = typeOf(value);
    if (!types.some((x) => typeMatches(x, actual))) {
      errors.push(`${path}: expected ${types.join(' | ')}, got ${actual}`);
      return errors;
    }
  }
  const en = schema['enum'];
  if (Array.isArray(en) && !en.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push(`${path}: must be one of ${JSON.stringify(en)}`);
  }
  if (typeOf(value) === 'object') {
    const obj = value as Record<string, unknown>;
    const props = (schema['properties'] ?? {}) as Record<string, JsonSchema>;
    const required = (schema['required'] ?? []) as string[];
    for (const r of required) {
      if (obj[r] === undefined) errors.push(`${path}.${r}: is required`);
    }
    for (const [k, v] of Object.entries(obj)) {
      const ps = props[k];
      if (ps) validateArgs(ps, v, `${path}.${k}`, errors);
      else if (schema['additionalProperties'] === false) errors.push(`${path}.${k}: unknown property`);
    }
  }
  if (Array.isArray(value) && schema['items'] && typeof schema['items'] === 'object') {
    value.forEach((item, i) => validateArgs(schema['items'] as JsonSchema, item, `${path}[${i}]`, errors));
  }
  if (Array.isArray(schema['allOf'])) {
    for (const sub of schema['allOf'] as JsonSchema[]) validateArgs(sub, value, path, errors);
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Request building
// ---------------------------------------------------------------------------

export class ToolInputError extends Error {}

function scalar(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

const DELIMITERS: Record<string, string> = { form: ',', simple: ',', spaceDelimited: ' ', pipeDelimited: '|' };

function serializeQuery(p: ParamBinding, value: unknown, qs: URLSearchParams): void {
  if (p.json) {
    qs.append(p.name, JSON.stringify(value));
    return;
  }
  const style = p.style ?? 'form';
  const explode = p.explode ?? style === 'form';
  if (Array.isArray(value)) {
    if (explode && style === 'form') for (const item of value) qs.append(p.name, scalar(item));
    else qs.append(p.name, value.map(scalar).join(DELIMITERS[style] ?? ','));
    return;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (style === 'deepObject') for (const [k, v] of entries) qs.append(`${p.name}[${k}]`, scalar(v));
    else if (explode) for (const [k, v] of entries) qs.append(k, scalar(v));
    else qs.append(p.name, entries.flatMap(([k, v]) => [k, scalar(v)]).join(','));
    return;
  }
  qs.append(p.name, scalar(value));
}

function serializeSimple(p: ParamBinding, value: unknown): string {
  if (p.json) return JSON.stringify(value);
  if (Array.isArray(value)) return value.map(scalar).join(',');
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    return p.explode
      ? entries.map(([k, v]) => `${k}=${scalar(v)}`).join(',')
      : entries.flatMap(([k, v]) => [k, scalar(v)]).join(',');
  }
  return scalar(value);
}

const HEADER_VALUE_OK = /^[\t\x20-\x7e\x80-\xff]*$/;

export interface BuiltRequest {
  url: URL;
  init: RequestInit & { headers: Headers };
}

export function buildRequest(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  manifest: Manifest,
  config: RuntimeConfig,
): BuiltRequest {
  const { http } = tool;
  let path = http.path;
  const qs = new URLSearchParams();
  const headers = new Headers();
  const cookies: string[] = [];

  for (const p of http.params) {
    const value = args[p.arg];
    if (value === undefined || value === null) {
      if (p.required) throw new ToolInputError(`Missing required ${p.in} parameter "${p.arg}"`);
      continue;
    }
    switch (p.in) {
      case 'path': {
        const s = serializeSimple(p, value);
        if (s === '' || s === '.' || s === '..') {
          throw new ToolInputError(`Path parameter "${p.arg}" must not be empty, "." or ".."`);
        }
        path = path.split(`{${p.name}}`).join(encodeURIComponent(s));
        break;
      }
      case 'query':
        serializeQuery(p, value, qs);
        break;
      case 'header': {
        const s = serializeSimple(p, value);
        if (!HEADER_VALUE_OK.test(s)) throw new ToolInputError(`Header parameter "${p.arg}" contains invalid characters`);
        headers.set(p.name, s);
        break;
      }
      case 'cookie':
        cookies.push(`${encodeURIComponent(p.name)}=${encodeURIComponent(serializeSimple(p, value))}`);
        break;
    }
  }
  if (/\{[^}]+\}/.test(path)) throw new ToolInputError(`Unresolved path template in ${path}`);

  // Join base URL and operation path, then enforce the allowlist.
  const base = config.baseUrl;
  const basePath = base.pathname.replace(/\/+$/, '');
  const url = new URL(base.origin + basePath + (path.startsWith('/') ? path : `/${path}`));
  for (const [k, v] of qs) url.searchParams.append(k, v);
  assertAllowed(url, base);

  // Authentication: first alternative whose credentials are all configured.
  applyAuth(http.security, manifest, config, url, headers, cookies);
  if (cookies.length) headers.set('cookie', cookies.join('; '));

  const init: RequestInit & { headers: Headers } = { method: http.method.toUpperCase(), headers, redirect: 'manual' };
  if (!headers.has('accept')) headers.set('accept', 'application/json, */*;q=0.8');
  headers.set('user-agent', `mcp-forge-runtime/${RUNTIME_VERSION}`);

  if (http.body) {
    const body = args[http.body.arg];
    if (body === undefined) {
      if (http.body.required) throw new ToolInputError(`Missing required request body "${http.body.arg}"`);
    } else {
      const ct = http.body.contentType;
      if (ct === 'application/x-www-form-urlencoded') {
        const form = new URLSearchParams();
        for (const [k, v] of Object.entries((body ?? {}) as Record<string, unknown>)) form.append(k, scalar(v));
        init.body = form.toString();
        headers.set('content-type', ct);
      } else if (ct === 'multipart/form-data') {
        const form = new FormData();
        for (const [k, v] of Object.entries((body ?? {}) as Record<string, unknown>)) form.append(k, scalar(v));
        init.body = form; // fetch sets the boundary
      } else if (ct.includes('json')) {
        init.body = JSON.stringify(body);
        headers.set('content-type', ct);
      } else {
        init.body = typeof body === 'string' ? body : JSON.stringify(body);
        headers.set('content-type', ct);
      }
    }
  }
  return { url, init };
}

export function assertAllowed(url: URL, base: URL): void {
  const basePath = base.pathname.replace(/\/+$/, '');
  const ok =
    url.origin === base.origin && (basePath === '' || url.pathname === basePath || url.pathname.startsWith(`${basePath}/`));
  if (!ok) throw new ToolInputError(`Refusing request outside the allowlisted base URL ${base.origin}${basePath}`);
}

function applyAuth(
  alternatives: string[][],
  manifest: Manifest,
  config: RuntimeConfig,
  url: URL,
  headers: Headers,
  cookies: string[],
): void {
  const creds = config.credentials;
  const has = (name: string): boolean => {
    const s = manifest.securitySchemes[name];
    return !!s && Object.values(s.env).every((v) => creds[v] !== undefined);
  };
  const chosen = alternatives.find((alt) => alt.length > 0 && alt.every(has));
  if (!chosen) return; // no auth required, or none configured: send unauthenticated
  for (const name of chosen) {
    const s = manifest.securitySchemes[name];
    if (!s) continue;
    if (s.type === 'apiKey') {
      const v = creds[s.env.value] ?? '';
      if (s.in === 'header') headers.set(s.name, v);
      else if (s.in === 'query') url.searchParams.set(s.name, v);
      else cookies.push(`${encodeURIComponent(s.name)}=${encodeURIComponent(v)}`);
    } else if (s.type === 'bearer') {
      headers.set('authorization', `Bearer ${creds[s.env.token] ?? ''}`);
    } else {
      const raw = `${creds[s.env.username] ?? ''}:${creds[s.env.password] ?? ''}`;
      headers.set('authorization', `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
  [key: string]: unknown;
}

function textResult(text: string, isError = false): ToolResult {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] };
}

async function readCapped(res: Response, cap: number): Promise<{ bytes: Uint8Array; truncated: boolean; total: number }> {
  if (!res.body) return { bytes: new Uint8Array(), truncated: false, total: 0 };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > cap) {
      chunks.push(value.subarray(0, cap - size));
      size = cap;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const bytes = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.byteLength;
  }
  return { bytes, truncated, total: size };
}

const MAX_REDIRECTS = 5;

export class ForgeRuntime {
  readonly config: RuntimeConfig;
  readonly limiter: RateLimiter;
  private readonly fetchImpl: typeof fetch;
  private readonly byName: Map<string, ToolDefinition>;

  constructor(
    readonly manifest: Manifest,
    env: Record<string, string | undefined> = process.env,
    overrides: RuntimeOverrides = {},
  ) {
    this.config = resolveConfig(manifest, env, overrides);
    this.limiter = new RateLimiter(this.config.rateLimitPerMinute);
    this.fetchImpl = overrides.fetch ?? fetch;
    this.byName = new Map(manifest.tools.map((t) => [t.name, t]));
  }

  private log(msg: string): void {
    // stderr only: stdout carries the stdio protocol. Never include headers, query values or bodies.
    if (this.config.logRequests) process.stderr.write(`[mcp-forge] ${msg}\n`);
  }

  async callTool(name: string, rawArgs: unknown, signal?: AbortSignal): Promise<ToolResult> {
    const tool = this.byName.get(name);
    if (!tool) return textResult(`Unknown tool "${name}"`, true);
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    const errors = validateArgs(tool.inputSchema, args);
    if (errors.length) return textResult(`Invalid arguments for ${name}:\n- ${errors.join('\n- ')}`, true);

    let built: BuiltRequest;
    try {
      built = buildRequest(tool, args, this.manifest, this.config);
    } catch (e) {
      if (e instanceof ToolInputError) return textResult(e.message, true);
      throw e;
    }

    const wait = this.limiter.take();
    if (wait > 0) {
      return textResult(
        `Rate limit reached (${this.config.rateLimitPerMinute} requests/minute). Retry in about ${Math.ceil(wait / 1000)}s.`,
        true,
      );
    }

    const label = `${tool.http.method.toUpperCase()} ${tool.http.path}`;
    const started = Date.now();
    const timeout = AbortSignal.timeout(this.config.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      let url = built.url;
      let res = await this.fetchImpl(url, { ...built.init, signal: combined });
      for (let i = 0; i < MAX_REDIRECTS && res.status >= 300 && res.status < 400 && res.headers.get('location'); i++) {
        const next = new URL(res.headers.get('location') as string, url);
        try {
          assertAllowed(next, this.config.baseUrl);
        } catch {
          await res.body?.cancel().catch(() => undefined);
          return textResult(`Upstream redirected outside the allowlisted base URL (to ${next.origin}); not followed.`, true);
        }
        await res.body?.cancel().catch(() => undefined);
        const method = res.status === 303 ? 'GET' : (built.init.method ?? 'GET');
        const init = { ...built.init, method, signal: combined };
        if (method === 'GET') delete init.body;
        url = next;
        res = await this.fetchImpl(url, init);
      }
      const cap = this.config.maxResponseBytes;
      const { bytes, truncated } = await readCapped(res, cap);
      let text = new TextDecoder().decode(bytes);
      const ct = res.headers.get('content-type') ?? '';
      if (!truncated && ct.includes('json') && text) {
        try {
          text = JSON.stringify(JSON.parse(text), null, 2);
          if (Buffer.byteLength(text) > cap) text = JSON.stringify(JSON.parse(text));
        } catch {
          // leave non-parseable JSON as-is
        }
      }
      this.log(`${label} -> ${res.status} (${Date.now() - started}ms)`);
      let out = `HTTP ${res.status} ${res.statusText}`.trim();
      if (ct) out += `\ncontent-type: ${ct}`;
      out += `\n\n${text}`;
      if (truncated) {
        out += `\n\n[mcp-forge: response truncated at ${cap} bytes. Narrow the request (filters, pagination) to see more.]`;
      }
      return textResult(out, res.status >= 400);
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      this.log(`${label} -> error ${err.name}`);
      if (timeout.aborted) return textResult(`Request timed out after ${this.config.timeoutMs}ms (${label}).`, true);
      if (signal?.aborted) return textResult(`Request cancelled (${label}).`, true);
      // Do not echo the URL: it may contain an API key in the query string.
      const code = err.cause?.code ? ` (${err.cause.code})` : '';
      return textResult(`Request failed for ${label}: ${err.name}: ${err.message}${code}`, true);
    }
  }

  /** A fresh low-level MCP server instance. Shared state (rate limiter, config) lives on the runtime. */
  createServer(): Server {
    const server = new Server(
      { name: this.manifest.name, version: this.manifest.version },
      { capabilities: { tools: {} } },
    );
    const tools = this.manifest.tools.map((t) => {
      const out: Record<string, unknown> = { name: t.name, description: t.description, inputSchema: t.inputSchema };
      if (t.title) out['title'] = t.title;
      out['annotations'] = t.annotations;
      return out;
    });
    server.setRequestHandler('tools/list', async () => ({ tools }) as never);
    server.setRequestHandler(
      'tools/call',
      async (req, ctx) => (await this.callTool(req.params.name, req.params.arguments, ctx.mcpReq.signal)) as never,
    );
    return server;
  }
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

export function startStdio(runtime: ForgeRuntime): { close(): Promise<void> } {
  return serveStdio(() => runtime.createServer(), {
    onerror: (e) => process.stderr.write(`[mcp-forge] ${e.message}\n`),
  });
}

/** Connects an in-process client (for tests). Returns the client-side transport. */
export function connectInMemory(runtime: ForgeRuntime): { clientTransport: InMemoryTransport; close(): Promise<void> } {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => runtime.createServer(), { transport: serverTransport });
  return { clientTransport, close: () => handle.close() };
}

export interface HttpServerHandle {
  url: string;
  close(): Promise<void>;
}

export interface HttpOptions {
  port: number;
  /** Bind address. Default 127.0.0.1. */
  host?: string;
  /** Extra hostnames accepted in the Host and Origin headers (e.g. a reverse-proxy name). */
  allowedHosts?: string[];
  /** Required to bind to a non-loopback address. */
  allowRemote?: boolean;
  /** Bearer token clients must send. Required with allowRemote; optional on loopback. */
  token?: string;
}

export const HTTP_TOKEN_ENV = 'MCP_FORGE_HTTP_TOKEN';
export const HTTP_ALLOWED_HOSTS_ENV = 'MCP_FORGE_ALLOWED_HOSTS';
export const MIN_HTTP_TOKEN_LENGTH = 16;

export function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

/** Normalise to the form `new URL().hostname` produces: lower case, IPv6 in brackets. */
function hostnameForm(h: string): string {
  const bare = h.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return bare.includes(':') ? `[${bare}]` : bare;
}

function hostnameOf(value: string, withScheme: boolean): string | undefined {
  try {
    return new URL(withScheme ? value : `http://${value}`).hostname;
  } catch {
    return undefined;
  }
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  if (!m?.[1]) return false;
  // Hash both sides so lengths match, then compare in constant time.
  const a = createHash('sha256').update(m[1].trim()).digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b);
}

function deny(res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...extra }).end(message);
}

/**
 * Streamable HTTP on `http://<host>:<port>/mcp`.
 *
 * Security model: binds to 127.0.0.1 by default. The Host header is always checked against
 * loopback names, the bind address and `allowedHosts` (DNS-rebinding protection), and a
 * browser Origin header must name one of the same hosts. Binding to a non-loopback address
 * requires `allowRemote` and a bearer token of at least 16 characters.
 */
export async function startHttp(runtime: ForgeRuntime, opts: HttpOptions): Promise<HttpServerHandle> {
  const host = opts.host ?? '127.0.0.1';
  const loopback = isLoopback(host);
  const token = opts.token && opts.token.length > 0 ? opts.token : undefined;
  if (!loopback) {
    if (!opts.allowRemote) {
      throw new Error(
        `Refusing to bind to non-loopback address ${host}: anyone who can reach it could call tools with your API ` +
          `credentials. Pass --allow-remote and set ${HTTP_TOKEN_ENV} to opt in.`,
      );
    }
    if (!token) throw new Error(`--allow-remote requires a bearer token: set ${HTTP_TOKEN_ENV}.`);
  }
  if (token && token.length < MIN_HTTP_TOKEN_LENGTH) {
    throw new Error(`${HTTP_TOKEN_ENV} must be at least ${MIN_HTTP_TOKEN_LENGTH} characters.`);
  }

  const allowed = new Set(['localhost', '127.0.0.1', '[::1]']);
  const wildcard = host === '0.0.0.0' || host === '::' || host === '[::]';
  if (!wildcard) allowed.add(hostnameForm(host));
  for (const h of opts.allowedHosts ?? []) if (h.trim()) allowed.add(hostnameForm(h));

  const handler = createMcpHandler(() => runtime.createServer(), {
    onerror: (e) => process.stderr.write(`[mcp-forge] ${e.message}\n`),
  });
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      // 1. Host header (always): blocks DNS rebinding and requests for unexpected names.
      const hostHeader = req.headers.host;
      const hostname = hostHeader ? hostnameOf(hostHeader, false) : undefined;
      if (!hostname || !allowed.has(hostname)) return deny(res, 403, 'Forbidden: Host not allowed');
      // 2. Origin (browsers only send it): must name an allowed host.
      const origin = req.headers.origin;
      if (origin !== undefined) {
        const originHost = hostnameOf(origin, true);
        if (!originHost || !allowed.has(originHost)) return deny(res, 403, 'Forbidden: Origin not allowed');
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== '/mcp') return deny(res, 404, 'Not found');
      // 3. Bearer token, when configured (always configured for remote binds).
      if (token && !tokenMatches(req.headers.authorization, token)) {
        return deny(res, 401, 'Unauthorized', { 'www-authenticate': 'Bearer' });
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
        else if (v !== undefined) headers.set(k, v);
      }
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const request = new Request(url, {
        method: req.method ?? 'GET',
        headers,
        body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
        duplex: 'half',
      } as RequestInit);
      await sendResponse(res, await handler.fetch(request));
    })().catch((e: Error) => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
      process.stderr.write(`[mcp-forge] http error: ${e.message}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, host, () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;
  const shownHost = wildcard ? '127.0.0.1' : hostnameForm(host);
  return {
    url: `http://${shownHost}:${actualPort}/mcp`,
    close: async () => {
      await handler.close?.();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** Read HTTP security settings shared by `mcp-forge serve` and generated servers. */
export function httpOptionsFromEnv(env: Record<string, string | undefined> = process.env): Pick<HttpOptions, 'token' | 'allowedHosts'> {
  const token = env[HTTP_TOKEN_ENV];
  const hosts = env[HTTP_ALLOWED_HOSTS_ENV];
  return {
    token: token ? token : undefined,
    allowedHosts: hosts ? hosts.split(',').map((h) => h.trim()).filter(Boolean) : undefined,
  };
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((v, k) => (headers[k] = v));
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  res.on('close', () => void reader.cancel().catch(() => undefined));
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

// ---------------------------------------------------------------------------
// CLI entry used by generated projects
// ---------------------------------------------------------------------------

export async function runFromArgv(manifest: Manifest, argv: string[]): Promise<void> {
  let http: number | undefined;
  let host: string | undefined;
  let allowRemote = false;
  const extraHosts: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--http') http = Number(argv[++i]);
    else if (a === '--host') host = argv[++i];
    else if (a === '--allow-remote') allowRemote = true;
    else if (a === '--allowed-hosts') extraHosts.push(...(argv[++i] ?? '').split(','));
    else if (a === '--help' || a === '-h') {
      process.stderr.write(
        `Usage: ${manifest.name} [--http <port>] [--host <addr>] [--allowed-hosts <a,b>] [--allow-remote]\n` +
          `Default transport is stdio. See .env.example and README.md for configuration and HTTP security.\n`,
      );
      return;
    } else throw new Error(`Unknown argument "${a}" (try --help)`);
  }
  const runtime = new ForgeRuntime(manifest);
  if (http !== undefined) {
    if (!Number.isInteger(http) || http < 0 || http > 65535) throw new Error('--http needs a port number');
    const fromEnv = httpOptionsFromEnv();
    const handle = await startHttp(runtime, {
      port: http,
      host,
      allowRemote,
      token: fromEnv.token,
      allowedHosts: [...(fromEnv.allowedHosts ?? []), ...extraHosts],
    });
    process.stderr.write(`[mcp-forge] ${manifest.name}: streamable HTTP on ${handle.url}\n`);
  } else {
    startStdio(runtime);
  }
}
