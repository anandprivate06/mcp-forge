export { loadSpec, parseSpecText, type LoadedSpec } from './load.js';
export { buildModel, type ApiModel, type NormOperation, type NormParam, type NormBody, type NormScheme } from './model.js';
export { convertSchema, mergeAllOf, resolvePointer, Warnings } from './schema.js';
export {
  buildManifest,
  sanitizeToolName,
  operationName,
  envPrefixFor,
  DEFAULT_MAX_TOOLS,
  type BuildOptions,
  type BuildResult,
} from './tools.js';
export { generateProject, renderProject, clientConfig, type GenerateOptions } from './generate.js';
export {
  ForgeRuntime,
  RateLimiter,
  buildRequest,
  validateArgs,
  resolveConfig,
  envNames,
  startStdio,
  startHttp,
  httpOptionsFromEnv,
  isLoopback,
  HTTP_TOKEN_ENV,
  HTTP_ALLOWED_HOSTS_ENV,
  type HttpOptions,
  connectInMemory,
  RUNTIME_VERSION,
  DEFAULTS,
  type Manifest,
  type ToolDefinition,
  type SecurityScheme,
  type RuntimeConfig,
  type RuntimeOverrides,
} from './runtime/server.js';

import { loadSpec } from './load.js';
import { buildModel } from './model.js';
import { buildManifest, type BuildOptions, type BuildResult } from './tools.js';

/** Load a spec (file path or http(s) URL) and build the tool manifest in one step. */
export async function forge(location: string, options: BuildOptions = {}): Promise<BuildResult> {
  const spec = await loadSpec(location);
  return buildManifest(buildModel(spec.doc, spec.sourceUrl), options);
}
