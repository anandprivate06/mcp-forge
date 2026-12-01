import type { JsonSchema, Manifest, ParamBinding, SecurityScheme, ToolDefinition } from './runtime/server.js';
import { RUNTIME_VERSION } from './runtime/server.js';
import type { ApiModel, NormOperation, NormScheme } from './model.js';

export const MAX_TOOL_NAME = 64;
export const MAX_DESCRIPTION = 1500;
export const DEFAULT_MAX_TOOLS = 40;

export interface BuildOptions {
  includeTags?: string[];
  excludeOps?: string[];
  readOnly?: boolean;
  /** Warn when more tools than this are generated. */
  maxTools?: number;
  name?: string;
  envPrefix?: string;
}

export interface BuildResult {
  manifest: Manifest;
  warnings: string[];
  /** Operations removed by filters, as "METHOD /path (reason)". */
  skipped: string[];
}

/** Tool names: [A-Za-z0-9_-], 1-64 chars. This is the intersection accepted by common MCP clients and LLM APIs. */
export function sanitizeToolName(raw: string): string {
  let s = raw
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  if (!s) s = 'operation';
  return s.slice(0, MAX_TOOL_NAME);
}

export function operationName(op: Pick<NormOperation, 'method' | 'path' | 'operationId'>): string {
  if (op.operationId) return sanitizeToolName(op.operationId);
  const parts = op.path
    .split('/')
    .filter(Boolean)
    .map((seg) => seg.replace(/[{}]/g, ''));
  return sanitizeToolName([op.method, ...parts].join('_'));
}

export function dedupe(name: string, taken: Set<string>): string {
  if (!taken.has(name)) {
    taken.add(name);
    return name;
  }
  for (let i = 2; ; i++) {
    const suffix = `_${i}`;
    const candidate = name.slice(0, MAX_TOOL_NAME - suffix.length) + suffix;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

/** Argument names: [A-Za-z0-9_.-], 1-64 chars. */
export function sanitizeArgName(raw: string): string {
  const s = raw.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '') || 'param';
  return s.slice(0, 64);
}

export function envPrefixFor(title: string): string {
  let s = title
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)
    .replace(/_+$/, '');
  if (!s) s = 'API';
  if (/^[0-9]/.test(s)) s = `API_${s}`;
  return s;
}

export function slugFor(title: string): string {
  const s = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/, '');
  return s || 'api';
}

function envSegment(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function schemeEnv(prefix: string, name: string, scheme: NormScheme): SecurityScheme {
  const base = `${prefix}_${envSegment(name) || 'AUTH'}`;
  if (scheme.type === 'apiKey') return { type: 'apiKey', in: scheme.in, name: scheme.name, env: { value: base } };
  if (scheme.type === 'bearer') return { type: 'bearer', env: { token: base.endsWith('_TOKEN') ? base : `${base}_TOKEN` } };
  return { type: 'basic', env: { username: `${base}_USERNAME`, password: `${base}_PASSWORD` } };
}

function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${esc}$`, 'i');
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}

function describe(op: NormOperation): string {
  const parts: string[] = [];
  if (op.summary) parts.push(op.summary.trim());
  if (op.description && op.description.trim() !== op.summary?.trim()) parts.push(op.description.trim());
  const http = `HTTP: ${op.method.toUpperCase()} ${op.path}`;
  const text = truncate(parts.join('\n\n'), MAX_DESCRIPTION);
  const out = text ? `${text}\n\n${http}` : http;
  return op.deprecated ? `[Deprecated] ${out}` : out;
}

function annotations(op: NormOperation, title?: string): ToolDefinition['annotations'] {
  const m = op.method;
  const readOnly = m === 'get' || m === 'head' || m === 'options';
  const a: ToolDefinition['annotations'] = {
    readOnlyHint: readOnly,
    idempotentHint: readOnly || m === 'put' || m === 'delete',
    openWorldHint: true,
  };
  if (!readOnly) a.destructiveHint = m === 'delete' || m === 'put' || m === 'patch';
  if (title) a.title = title;
  return a;
}

function buildTool(op: NormOperation, name: string, schemes: Record<string, SecurityScheme>): ToolDefinition {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  const params: ParamBinding[] = [];
  const used = new Set<string>();

  for (const p of op.parameters) {
    let arg = sanitizeArgName(p.name);
    if (used.has(arg)) arg = sanitizeArgName(`${p.in}_${p.name}`);
    let n = 2;
    const baseArg = arg;
    while (used.has(arg)) arg = `${baseArg}_${n++}`;
    used.add(arg);
    const schema: JsonSchema = { ...p.schema };
    const desc = p.description ?? (schema['description'] as string | undefined);
    const where = `${p.in} parameter${arg !== p.name ? ` "${p.name}"` : ''}`;
    schema['description'] = desc ? `${desc} (${where})` : `(${where})`;
    if (p.deprecated) schema['deprecated'] = true;
    properties[arg] = schema;
    if (p.required) required.push(arg);
    const binding: ParamBinding = { arg, name: p.name, in: p.in, required: p.required };
    if (p.style) binding.style = p.style;
    if (p.explode !== undefined) binding.explode = p.explode;
    if (p.json) binding.json = true;
    params.push(binding);
  }

  let body: ToolDefinition['http']['body'];
  if (op.body) {
    let arg = 'body';
    if (used.has(arg)) arg = 'requestBody';
    while (used.has(arg)) arg = `_${arg}`;
    const schema: JsonSchema = { ...op.body.schema };
    const desc = op.body.description ?? (schema['description'] as string | undefined);
    schema['description'] = `${desc ? `${desc} ` : ''}(request body, sent as ${op.body.contentType})`;
    properties[arg] = schema;
    if (op.body.required) required.push(arg);
    body = { arg, contentType: op.body.contentType, required: op.body.required };
  }

  const inputSchema: JsonSchema = { type: 'object', properties, additionalProperties: false };
  if (required.length) inputSchema['required'] = required;

  const security = op.security
    .filter((alt) => alt.every((s) => schemes[s] !== undefined))
    .map((alt) => [...alt]);

  const tool: ToolDefinition = {
    name,
    description: describe(op),
    inputSchema,
    annotations: annotations(op, op.summary ? truncate(op.summary, 100) : undefined),
    http: { method: op.method, path: op.path, params, security },
  };
  if (body) tool.http.body = body;
  if (op.summary) tool.title = truncate(op.summary, 100);
  if (op.operationId) tool.operationId = op.operationId;
  return tool;
}

export function buildManifest(model: ApiModel, options: BuildOptions = {}): BuildResult {
  const skipped: string[] = [];
  const envPrefix = options.envPrefix ? envSegment(options.envPrefix) : envPrefixFor(model.title);
  if (!envPrefix) throw new Error('Invalid --env-prefix');
  const warnings = model.warnings.map((w) => w.replaceAll('<PREFIX>', envPrefix));

  const securitySchemes: Record<string, SecurityScheme> = {};
  const takenEnv = new Set<string>();
  for (const [name, s] of Object.entries(model.securitySchemes)) {
    const scheme = schemeEnv(envPrefix, name, s);
    for (const v of Object.values(scheme.env)) {
      if (takenEnv.has(v)) throw new Error(`Two security schemes map to the same env var ${v}; use --env-prefix or rename`);
      takenEnv.add(v);
    }
    securitySchemes[name] = scheme;
  }

  const includeTags = (options.includeTags ?? []).map((t) => t.toLowerCase());
  const exclude = (options.excludeOps ?? []).map(globToRegExp);
  const taken = new Set<string>();
  const tools: ToolDefinition[] = [];
  for (const op of model.operations) {
    const label = `${op.method.toUpperCase()} ${op.path}`;
    if (options.readOnly && op.method !== 'get' && op.method !== 'head') {
      skipped.push(`${label} (read-only mode)`);
      continue;
    }
    if (includeTags.length && !op.tags.some((t) => includeTags.includes(t.toLowerCase()))) {
      skipped.push(`${label} (tag not included)`);
      continue;
    }
    const baseName = operationName(op);
    if (exclude.some((re) => re.test(baseName) || (op.operationId !== undefined && re.test(op.operationId)))) {
      skipped.push(`${label} (excluded)`);
      continue;
    }
    const name = dedupe(baseName, taken);
    if (name !== baseName) warnings.push(`Tool name "${baseName}" was duplicated; ${label} is named "${name}"`);
    tools.push(buildTool(op, name, securitySchemes));
  }

  const maxTools = options.maxTools ?? DEFAULT_MAX_TOOLS;
  if (tools.length > maxTools) {
    warnings.push(
      `${tools.length} tools generated (more than ${maxTools}). Large tool lists use up model context and can make tool ` +
        'selection less reliable; consider --include-tags, --exclude-ops or --read-only.',
    );
  }
  if (tools.length === 0) warnings.push('No tools were generated (check your filters).');

  const manifest: Manifest = {
    forgeVersion: RUNTIME_VERSION,
    name: options.name ?? `${slugFor(model.title)}-mcp`,
    title: model.title,
    version: model.version,
    envPrefix,
    baseUrl: model.baseUrl,
    securitySchemes,
    tools,
  };
  return { manifest, warnings, skipped };
}
