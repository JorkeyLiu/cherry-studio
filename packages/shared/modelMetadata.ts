import * as z from 'zod'

/**
 * models.dev-backed optional model metadata registry — shared contracts.
 *
 * Product invariants (never relax without a product decision):
 * - This registry is enrichment only. It MUST NEVER gate model admission or
 *   basic requests: user-configured or provider-returned model ids remain
 *   requestable when the network/cache/schema/lookup fails or the id is
 *   mapped/unknown.
 * - Model facts are canonical/standard capabilities from `models.json`,
 *   independent of proxy endpoint restrictions. Model identity never uses the
 *   API URL, `group`, editable `name`, provider brand id, or `owned_by`:
 *   resolution is by canonical model id only (see the matching contract on
 *   `resolveCanonicalModel`).
 * - `models.json` publishes no provider-specific pricing or reasoning
 *   options. Provider-specific `reasoning_options` from `api.json` are kept
 *   as serving metadata under `providers[*].models` and never merged into
 *   canonical `models` facts.
 * - External absent optional fields mean unknown, not false. Required
 *   models.dev booleans normalize to supported/unsupported after validated
 *   parsing.
 * - External data must not be persisted into the existing `llm` Redux slice
 *   or overwrite user model objects. The snapshot below is renderer
 *   memory-only / Main cache-file-only.
 * - Connection (provider-settings) logos keep the separate provider-source
 *   list from `api.json`; model logos use the canonical lab (see below).
 *   Logo safety gates stay fail-closed.
 */

/** Canonical source tag carried on every snapshot. */
export const MODEL_METADATA_SOURCE = 'models.dev' as const

/** Upstream canonical model-facts endpoint owned by the Main ModelMetadataService. */
export const MODEL_METADATA_ENDPOINT = 'https://models.dev/models.json'

/**
 * Upstream provider-source list endpoint. Owned by the Main
 * ModelMetadataService for connection-logo attribution and for model-centric
 * reference serving display (`snapshot.providers[canonicalLab]` via
 * `resolveReferenceServingModel`; display-only, never request identity).
 * Model capability facts and model logos never read this endpoint by user
 * connection; reference serving reads it only by canonical lab.
 */
export const MODEL_METADATA_PROVIDER_SOURCES_ENDPOINT = 'https://models.dev/api.json'

/** Version of the Main on-disk cache envelope (v4 = canonical + provider serving full metadata). */
export const MODEL_METADATA_CACHE_VERSION = 4

/** Background refresh cadence: no more than once per 24h. */
export const MODEL_METADATA_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000

/** Network timeout for a single upstream fetch. */
export const MODEL_METADATA_FETCH_TIMEOUT_MS = 15_000

/**
 * Maximum accepted upstream response size. The live canonical payload is
 * currently well under a megabyte; this leaves generous headroom while
 * bounding memory/disk abuse. Enforced in UTF-8 bytes, never JS string
 * length. Applies per endpoint fetch.
 */
export const MODEL_METADATA_MAX_BYTES = 10 * 1024 * 1024

/**
 * Proportional raw-normalization bounds inside the total byte cap. Live
 * canonical data is ~408 models; every bound below carries several times
 * headroom over that. On excess the offending entry is skipped and a wholly
 * disproportionate payload rejects the snapshot; requests are never blocked
 * either way because the registry never gates.
 */
export interface ModelMetadataNormalizationLimits {
  maxProviders: number
  maxTotalModels: number
  maxModelsPerProvider: number
  maxKeyLength: number
  maxStringLength: number
  maxModalities: number
  maxReasoningOptions: number
  maxEffortValues: number
  maxEffortValueLength: number
}

export const DEFAULT_NORMALIZATION_LIMITS: ModelMetadataNormalizationLimits = {
  maxProviders: 1000,
  maxTotalModels: 20000,
  maxModelsPerProvider: 2000,
  maxKeyLength: 256,
  maxStringLength: 1024,
  maxModalities: 32,
  maxReasoningOptions: 16,
  maxEffortValues: 32,
  maxEffortValueLength: 64
}

/**
 * Dictionary keys that must never be assigned through computed indexing:
 * `obj['__proto__'] = value` mutates the prototype instead of creating an
 * own property. Such keys are skipped during normalization and rejected at
 * lookup, so upstream data can never confuse the canonical dictionaries.
 */
const UNSAFE_METADATA_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

export function isSafeMetadataKey(key: string): boolean {
  return !UNSAFE_METADATA_KEYS.has(key)
}

/** Relative cache file location under the existing userData Cache convention. */
export const MODEL_METADATA_CACHE_REL_PATH = 'model-metadata/models-dev-models.json'

export type ModelMetadataSource = typeof MODEL_METADATA_SOURCE

export interface ModelMetadataModalities {
  input: string[]
  output: string[]
}

export interface ModelMetadataLimits {
  context?: number
  output?: number
  input?: number
}

export interface NormalizedModelMetadata {
  /** Exact canonical model id (the upstream record key, e.g. `moonshotai/kimi-k3`). */
  id: string
  name?: string
  family?: string
  knowledgeCutoff?: string
  releaseDate?: string
  lastUpdated?: string
  modalities: ModelMetadataModalities
  /** Tri-state throughout: true/false known, undefined unknown. */
  attachment?: boolean
  toolCall?: boolean
  structuredOutput?: boolean
  temperature?: boolean
  reasoning?: boolean
  limits?: ModelMetadataLimits
}

export interface NormalizedProviderServingCost {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

export interface NormalizedProviderServingModel {
  /** Exact serving id (key), may differ from display name. */
  id?: string
  /**
   * Explicit upstream `canonical_model_id` for this serving record, when
   * published. Optional/fail-soft: absent or malformed values stay undefined
   * and never reject the record or snapshot. Display enrichment only; never
   * request identity, never used to rewrite the serving id.
   */
  canonicalModelId?: string
  name?: string
  description?: string
  family?: string
  knowledgeCutoff?: string
  releaseDate?: string
  lastUpdated?: string
  modalities?: ModelMetadataModalities
  /** Tri-state: true/false known, undefined unknown. */
  attachment?: boolean
  toolCall?: boolean
  structuredOutput?: boolean
  temperature?: boolean
  reasoning?: boolean
  limits?: ModelMetadataLimits
  cost?: NormalizedProviderServingCost
  /** Normalized effort values extracted from `reasoning_options` type `effort`; `max` is mapped to `xhigh`. */
  effort?: string[]
}

export interface NormalizedProviderSource {
  api: string
  name: string
  /** Provider-specific serving models, keyed by exact model id. Never merged into canonical `models`. */
  models?: Record<string, NormalizedProviderServingModel>
}

export interface ModelMetadataSnapshot {
  source: ModelMetadataSource
  /** Epoch ms of the successful upstream fetch that produced this snapshot. */
  fetchedAt: number
  etag?: string
  /** Canonical models keyed by exact canonical id (`lab/name`). */
  models: Record<string, NormalizedModelMetadata>
  /** Provider sources keyed by source id — connection logos + model-centric reference serving display. */
  providers: Record<string, NormalizedProviderSource>
}

export type ModelMetadataRefreshReason =
  | 'http-error'
  | 'not-modified'
  | 'unexpected-content-type'
  | 'response-too-large'
  | 'invalid-json'
  | 'schema-mismatch'
  | 'network-error'
  | 'timeout'
  | 'fresh-cache'

export interface ModelMetadataRefreshResult {
  ok: boolean
  fetchedAt?: number
  notModified?: boolean
  reason?: ModelMetadataRefreshReason
}

/**
 * Reactive models.dev registry status shared across Main/preload/renderer.
 *
 * - `loading`: no snapshot yet and a read/fetch is still in progress.
 * - `ready`: a snapshot is available; a failed background refresh stays ready.
 * - `unavailable`: no snapshot and the read/fetch round completed with a
 *   failure. `reason` is always a sanitized `ModelMetadataRefreshReason`
 *   (status/reason only — never bodies or file paths).
 */
export type ModelMetadataStatusKind = 'loading' | 'ready' | 'unavailable'

export interface ModelMetadataStatus {
  kind: ModelMetadataStatusKind
  /** Stable last-known-good snapshot; null until the first success. */
  snapshot: ModelMetadataSnapshot | null
  /** Present only when `kind` is `unavailable`. */
  reason?: ModelMetadataRefreshReason
}

const MODEL_METADATA_FAILURE_REASONS: ReadonlySet<string> = new Set<string>([
  'http-error',
  'unexpected-content-type',
  'response-too-large',
  'invalid-json',
  'schema-mismatch',
  'network-error',
  'timeout'
])

/** Keep only sanitized failure reasons at the status boundary. */
export function asSafeMetadataFailureReason(reason: unknown): ModelMetadataRefreshReason | undefined {
  return typeof reason === 'string' && MODEL_METADATA_FAILURE_REASONS.has(reason)
    ? (reason as ModelMetadataRefreshReason)
    : undefined
}

/**
 * Pure status-machine helper: snapshot wins (ready, refresh failures
 * included), otherwise an in-flight round means loading, otherwise a
 * completed failure means unavailable with its safe reason.
 */
export function toModelMetadataStatus(args: {
  snapshot: ModelMetadataSnapshot | null
  inFlight: boolean
  failureReason?: ModelMetadataRefreshReason
}): ModelMetadataStatus {
  if (args.snapshot) return { kind: 'ready', snapshot: args.snapshot }
  if (args.inFlight) return { kind: 'loading', snapshot: null }
  const reason = asSafeMetadataFailureReason(args.failureReason)
  if (reason) return { kind: 'unavailable', snapshot: null, reason }
  return { kind: 'loading', snapshot: null }
}

/** Defensively parse a status crossing the IPC boundary. Null on mismatch. */
export function parseModelMetadataStatus(data: unknown): ModelMetadataStatus | null {
  if (typeof data !== 'object' || data === null) return null
  const record = data as Record<string, unknown>
  const kind = record['kind']
  if (kind !== 'loading' && kind !== 'ready' && kind !== 'unavailable') return null
  const rawSnapshot = record['snapshot']
  const snapshot = rawSnapshot === null || rawSnapshot === undefined ? null : parseModelMetadataSnapshot(rawSnapshot)
  if (snapshot === null && rawSnapshot !== null && rawSnapshot !== undefined) return null
  if (kind === 'ready' && !snapshot) return null
  if (kind === 'unavailable') {
    const reason = asSafeMetadataFailureReason(record['reason'])
    if (!reason) return null
    return { kind, snapshot: null, reason }
  }
  return { kind, snapshot }
}

// ---------------------------------------------------------------------------
// Defensive zod validation
// ---------------------------------------------------------------------------

const ModalitiesSchema = z.looseObject({
  input: z.array(z.string()).default([]),
  output: z.array(z.string()).default([])
})

const LimitsSchema = z.looseObject({
  context: z.number().optional(),
  output: z.number().optional(),
  input: z.number().optional()
})

const NormalizedModelSchema = z.looseObject({
  id: z.string(),
  name: z.string().optional(),
  family: z.string().optional(),
  knowledgeCutoff: z.string().optional(),
  releaseDate: z.string().optional(),
  lastUpdated: z.string().optional(),
  modalities: ModalitiesSchema.default({ input: [], output: [] }),
  attachment: z.boolean().optional(),
  toolCall: z.boolean().optional(),
  structuredOutput: z.boolean().optional(),
  temperature: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  limits: LimitsSchema.optional()
})

const ProviderServingCostSchema = z.looseObject({
  input: z.number().optional(),
  output: z.number().optional(),
  cacheRead: z.number().optional(),
  cacheWrite: z.number().optional()
})

const NormalizedProviderServingModelSchema = z.looseObject({
  id: z.string().optional(),
  // Optional upstream explicit canonical mapping (canonical_model_id is
  // normalized to canonicalModelId). Absent on older caches stays readable.
  canonicalModelId: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  family: z.string().optional(),
  knowledgeCutoff: z.string().optional(),
  releaseDate: z.string().optional(),
  lastUpdated: z.string().optional(),
  modalities: ModalitiesSchema.optional(),
  attachment: z.boolean().optional(),
  toolCall: z.boolean().optional(),
  structuredOutput: z.boolean().optional(),
  temperature: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  limits: LimitsSchema.optional(),
  cost: ProviderServingCostSchema.optional(),
  effort: z.array(z.string()).optional()
})

const NormalizedProviderSourceSchema = z.looseObject({
  api: z.string(),
  name: z.string(),
  models: z.record(z.string(), NormalizedProviderServingModelSchema).optional()
})

export const ModelMetadataSnapshotSchema = z.looseObject({
  source: z.literal(MODEL_METADATA_SOURCE),
  fetchedAt: z.number(),
  etag: z.string().optional(),
  models: z.record(z.string(), NormalizedModelSchema),
  providers: z.record(z.string(), NormalizedProviderSourceSchema)
})

export const ModelMetadataCacheEnvelopeSchema = z.looseObject({
  version: z.literal(MODEL_METADATA_CACHE_VERSION),
  fetchedAt: z.number(),
  etag: z.string().optional(),
  snapshot: ModelMetadataSnapshotSchema
})

export type ModelMetadataCacheEnvelope = z.infer<typeof ModelMetadataCacheEnvelopeSchema>

/** Top-level raw endpoint shape: a record of id -> model-ish / source-ish. */
const RawRecordSchema = z.record(z.string(), z.unknown())

// ---------------------------------------------------------------------------
// Normalization (raw endpoints -> bounded snapshot parts)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown, maxLength: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength ? value : undefined
}

/** Validated boolean parsing: non-boolean (including absent) stays unknown. */
function asBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asLowerStringArray(value: unknown, limits: ModelMetadataNormalizationLimits): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    if (out.length >= limits.maxModalities) break
    if (typeof entry === 'string' && entry.trim().length > 0 && entry.length <= limits.maxStringLength) {
      out.push(entry.trim().toLowerCase())
    }
  }
  return out
}

function normalizeLimits(value: unknown): ModelMetadataLimits | undefined {
  if (!isRecord(value)) return undefined
  const limits: ModelMetadataLimits = {}
  const context = asFiniteNumber(value['context'])
  const output = asFiniteNumber(value['output'])
  const input = asFiniteNumber(value['input'])
  if (context !== undefined) limits.context = context
  if (output !== undefined) limits.output = output
  if (input !== undefined) limits.input = input
  return Object.keys(limits).length > 0 ? limits : undefined
}

function normalizeCanonicalModel(
  key: string,
  raw: unknown,
  limits: ModelMetadataNormalizationLimits
): NormalizedModelMetadata | null {
  if (!isRecord(raw)) return null
  const modalities = isRecord(raw['modalities'])
    ? {
        input: asLowerStringArray(raw['modalities']['input'], limits),
        output: asLowerStringArray(raw['modalities']['output'], limits)
      }
    : { input: [], output: [] }
  const model: NormalizedModelMetadata = { id: key, modalities }

  const name = asString(raw['name'], limits.maxStringLength)
  const family = asString(raw['family'], limits.maxStringLength)
  const knowledgeCutoff = asString(raw['knowledge'], limits.maxStringLength)
  const releaseDate = asString(raw['release_date'], limits.maxStringLength)
  const lastUpdated = asString(raw['last_updated'], limits.maxStringLength)
  if (name !== undefined) model.name = name
  if (family !== undefined) model.family = family
  if (knowledgeCutoff !== undefined) model.knowledgeCutoff = knowledgeCutoff
  if (releaseDate !== undefined) model.releaseDate = releaseDate
  if (lastUpdated !== undefined) model.lastUpdated = lastUpdated

  // Required upstream booleans normalize to supported/unsupported only after
  // validated boolean parsing; absent/non-boolean stays unknown (undefined).
  const attachment = asBool(raw['attachment'])
  const toolCall = asBool(raw['tool_call'])
  const structuredOutput = asBool(raw['structured_output'])
  const temperature = asBool(raw['temperature'])
  const reasoning = asBool(raw['reasoning'])
  if (attachment !== undefined) model.attachment = attachment
  if (toolCall !== undefined) model.toolCall = toolCall
  if (structuredOutput !== undefined) model.structuredOutput = structuredOutput
  if (temperature !== undefined) model.temperature = temperature
  if (reasoning !== undefined) model.reasoning = reasoning

  const modelLimits = normalizeLimits(raw['limit'])
  if (modelLimits !== undefined) model.limits = modelLimits

  return model
}

/**
 * Normalize a raw `https://models.dev/models.json` payload (flat canonical
 * id -> model map) into the bounded canonical models record. Returns null
 * when the top level is not a record or when no usable model remains;
 * individually malformed or over-long entries are skipped so one bad entry
 * never poisons the snapshot. `models.json` publishes no pricing or
 * reasoning options, so those fields are never filled here. Optional
 * `limits` override exists for tests.
 */
export function normalizeCanonicalModelsPayload(
  raw: unknown,
  limits: ModelMetadataNormalizationLimits = DEFAULT_NORMALIZATION_LIMITS
): Record<string, NormalizedModelMetadata> | null {
  const parsed = RawRecordSchema.safeParse(raw)
  if (!parsed.success) return null
  const models: Record<string, NormalizedModelMetadata> = {}
  let totalModels = 0
  for (const [key, modelRaw] of Object.entries(parsed.data)) {
    if (!isSafeMetadataKey(key) || key.length === 0 || key.length > limits.maxKeyLength) continue
    const normalized = normalizeCanonicalModel(key, modelRaw, limits)
    if (!normalized) continue
    models[key] = normalized
    totalModels += 1
    if (totalModels > limits.maxTotalModels) return null
  }
  if (Object.keys(models).length === 0) return null
  return models
}

function normalizeReasoningEffortValues(
  value: unknown,
  limits: ModelMetadataNormalizationLimits
): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  const eff: string[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    if (eff.length >= limits.maxReasoningOptions) break
    const type = asString(entry['type'], limits.maxStringLength)
    if (type !== 'effort') continue
    const rawValues = Array.isArray(entry['values']) ? entry['values'] : []
    for (const v of rawValues) {
      if (eff.length >= limits.maxEffortValues) break
      if (typeof v !== 'string' || v.length === 0 || v.length > limits.maxEffortValueLength) continue
      const lower = v.trim().toLowerCase()
      if (!lower) continue
      const mapped = lower === 'max' ? 'xhigh' : lower
      if (seen.has(mapped)) continue
      seen.add(mapped)
      eff.push(mapped)
    }
  }
  return eff.length > 0 ? eff : undefined
}

function normalizeProviderServingCost(value: unknown): NormalizedProviderServingCost | undefined {
  if (!isRecord(value)) return undefined
  const cost: NormalizedProviderServingCost = {}
  const input = asFiniteNumber(value['input'])
  const output = asFiniteNumber(value['output'])
  const cacheRead = asFiniteNumber(value['cache_read'] ?? value['cacheRead'] ?? value['input_cache_read'])
  const cacheWrite = asFiniteNumber(value['cache_write'] ?? value['cacheWrite'] ?? value['input_cache_write'])
  if (input !== undefined) cost.input = input
  if (output !== undefined) cost.output = output
  if (cacheRead !== undefined) cost.cacheRead = cacheRead
  if (cacheWrite !== undefined) cost.cacheWrite = cacheWrite
  return Object.keys(cost).length > 0 ? cost : undefined
}

function normalizeProviderServingModalities(
  value: unknown,
  limits: ModelMetadataNormalizationLimits
): ModelMetadataModalities | undefined {
  if (!isRecord(value)) return undefined
  const input = asLowerStringArray(value['input'], limits)
  const output = asLowerStringArray(value['output'], limits)
  if (input.length === 0 && output.length === 0) return undefined
  return { input, output }
}

function normalizeProviderServingModel(
  raw: unknown,
  limits: ModelMetadataNormalizationLimits
): NormalizedProviderServingModel | null {
  if (!isRecord(raw)) return null
  const out: NormalizedProviderServingModel = {}

  const id = asString(raw['id'], limits.maxStringLength)
  // Explicit upstream canonical mapping, fail-soft: a missing, non-string,
  // blank, over-long, or unsafe value stays undefined and never rejects the
  // record. The value is taken verbatim (trimmed only) — normalization never
  // strips a suffix such as `:free` or `-contributor` to invent a mapping.
  const rawCanonicalModelId = asString(raw['canonical_model_id'] ?? raw['canonicalModelId'], limits.maxKeyLength)
  const canonicalModelId = rawCanonicalModelId?.trim()
  const validCanonicalModelId =
    canonicalModelId && canonicalModelId.length > 0 && isSafeMetadataKey(canonicalModelId)
      ? canonicalModelId
      : undefined
  const name = asString(raw['name'], limits.maxStringLength)
  const description = asString(raw['description'], limits.maxStringLength)
  const family = asString(raw['family'], limits.maxStringLength)
  const knowledgeCutoff = asString(raw['knowledge'] ?? raw['knowledge_cutoff'], limits.maxStringLength)
  const releaseDate = asString(raw['release_date'], limits.maxStringLength)
  const lastUpdated = asString(raw['last_updated'], limits.maxStringLength)

  if (id !== undefined) out.id = id
  if (validCanonicalModelId !== undefined) out.canonicalModelId = validCanonicalModelId
  if (name !== undefined) out.name = name
  if (description !== undefined) out.description = description
  if (family !== undefined) out.family = family
  if (knowledgeCutoff !== undefined) out.knowledgeCutoff = knowledgeCutoff
  if (releaseDate !== undefined) out.releaseDate = releaseDate
  if (lastUpdated !== undefined) out.lastUpdated = lastUpdated

  const modalities = normalizeProviderServingModalities(raw['modalities'], limits)
  if (modalities) out.modalities = modalities

  const attachment = asBool(raw['attachment'])
  const toolCall = asBool(raw['tool_call'])
  const structuredOutput = asBool(raw['structured_output'])
  const temperature = asBool(raw['temperature'])
  const reasoning = asBool(raw['reasoning'])
  if (attachment !== undefined) out.attachment = attachment
  if (toolCall !== undefined) out.toolCall = toolCall
  if (structuredOutput !== undefined) out.structuredOutput = structuredOutput
  if (temperature !== undefined) out.temperature = temperature
  if (reasoning !== undefined) out.reasoning = reasoning

  const limitsVal = normalizeLimits(raw['limit'])
  if (limitsVal !== undefined) out.limits = limitsVal

  const cost = normalizeProviderServingCost(raw['cost'])
  if (cost !== undefined) out.cost = cost

  const effort = normalizeReasoningEffortValues(raw['reasoning_options'], limits)
  if (effort) out.effort = effort

  // Keep record if any recognized stable display field was extracted.
  // An isolated `id` alone (without any other display field) is not
  // considered a useful serving record — it would pollute the map with
  // trivial entries like `anything: {id:'anything'}` from the legacy
  // fixture, while the exact-serving resolver still requires a non-trivial
  // record to surface.
  if (Object.keys(out).length === 0) return null
  if (Object.keys(out).length === 1 && out.id !== undefined) return null
  return out
}

/**
 * Normalize a raw `https://models.dev/api.json` payload into the provider-source
 * list with optional provider-specific serving metadata. Each source keeps
 * `api` + `name` for connection-logo attribution, and when the upstream
 * publishes `models`, stable display fields are kept under
 * `providers[*].models` (id/name/description/family, modalities,
 * reasoning/tool_call/structured_output/temperature/attachment, limit
 * context/output, release_date/last_updated/knowledge, cost, reasoning_options
 * effort with `max` mapped to `xhigh`). Provider serving records are never
 * merged into canonical `models` and never overwrite canonical entries; they
 * are accessed through the exact owning-provider+serving-id request helper
 * and the display-only official serving-ID reverse association.
 * Returns null when the top level is not a record; an empty record is a
 * usable (if logo-poor) result, never a failure. Optional `limits` override
 * exists for tests.
 */
export function normalizeProviderSourcesPayload(
  raw: unknown,
  limits: ModelMetadataNormalizationLimits = DEFAULT_NORMALIZATION_LIMITS
): Record<string, NormalizedProviderSource> | null {
  const parsed = RawRecordSchema.safeParse(raw)
  if (!parsed.success) return null
  const providers: Record<string, NormalizedProviderSource> = {}
  for (const [sourceId, providerRaw] of Object.entries(parsed.data)) {
    if (!isSafeMetadataKey(sourceId) || sourceId.length === 0 || sourceId.length > limits.maxKeyLength) continue
    if (!isRecord(providerRaw)) continue
    if (Object.keys(providers).length >= limits.maxProviders) return null
    const source: NormalizedProviderSource = {
      api: asString(providerRaw['api'], limits.maxStringLength) ?? '',
      name: asString(providerRaw['name'], limits.maxStringLength) ?? sourceId
    }
    const modelsRaw = providerRaw['models']
    if (isRecord(modelsRaw)) {
      const models: Record<string, NormalizedProviderServingModel> = {}
      let count = 0
      for (const [modelKey, modelRaw] of Object.entries(modelsRaw)) {
        if (!isSafeMetadataKey(modelKey) || modelKey.length === 0 || modelKey.length > limits.maxKeyLength) continue
        if (count >= limits.maxModelsPerProvider) break
        const norm = normalizeProviderServingModel(modelRaw, limits)
        if (!norm) continue
        models[modelKey] = norm
        count += 1
      }
      if (Object.keys(models).length > 0) source.models = models
    }
    providers[sourceId] = source
  }
  return providers
}

/** Defensively parse a snapshot (IPC/cache boundary). Null on any mismatch. */
export function parseModelMetadataSnapshot(data: unknown): ModelMetadataSnapshot | null {
  const parsed = ModelMetadataSnapshotSchema.safeParse(data)
  return parsed.success ? { ...parsed.data, source: MODEL_METADATA_SOURCE } : null
}

/**
 * Defensively parse the Main on-disk cache envelope. Accepts the versioned
 * v4 envelope and (forward-compat) a bare v4 snapshot; null when neither
 * parses. v1 (api.json-shaped), v2 (no serving models), and v3 (effort-only
 * serving) caches are rejected by the version literal — this is a Main cache
 * format change, not a Redux migration. Prior snapshots are accepted as bare
 * snapshots for forward compat via the loose provider schema (missing `models`
 * stays undefined).
 */
export function parseModelMetadataCache(data: unknown): { snapshot: ModelMetadataSnapshot; etag?: string } | null {
  const envelope = ModelMetadataCacheEnvelopeSchema.safeParse(data)
  if (envelope.success) {
    return {
      snapshot: { ...envelope.data.snapshot, source: MODEL_METADATA_SOURCE },
      etag: envelope.data.etag ?? envelope.data.snapshot.etag
    }
  }
  const snapshot = parseModelMetadataSnapshot(data)
  return snapshot ? { snapshot, etag: snapshot.etag } : null
}

// ---------------------------------------------------------------------------
// Provider-specific serving metadata (never merged into canonical)
// ---------------------------------------------------------------------------

/**
 * Resolve the exact provider-serving metadata record for a model id inside
 * one source. Exact trimmed model-id only (case-sensitive, no basename or
 * case-fold), zero model record -> undefined. Provider-specific records never
 * merge into canonical capabilities and never overwrite canonical fields.
 * Request-lane helper (owning-provider source mapping for serving
 * suggestions and connection logos); Edit Model display uses
 * `resolveReferenceServingModel` instead. Never throws.
 */
export function resolveProviderServingModel(
  sourceId: string | null | undefined,
  modelId: string | undefined | null,
  snapshot: ModelMetadataSnapshot | null | undefined
): NormalizedProviderServingModel | undefined {
  if (!sourceId || !modelId || !snapshot) return undefined
  if (!isSafeMetadataKey(sourceId)) return undefined
  const key = modelId.trim()
  if (!key || !isSafeMetadataKey(key)) return undefined
  const providers = (snapshot as { providers?: unknown }).providers
  if (!providers || typeof providers !== 'object') return undefined
  const source = (providers as Record<string, unknown>)[sourceId]
  if (!source || typeof source !== 'object') return undefined
  const models = (source as { models?: unknown }).models
  if (!models || typeof models !== 'object') return undefined
  const entry = (models as Record<string, unknown>)[key]
  if (!entry || typeof entry !== 'object') return undefined
  return entry as NormalizedProviderServingModel
}

/**
 * Resolve provider-specific serving effort values for a model id inside one
 * source. Exact trimmed model-id only (case-sensitive, no basename or
 * case-fold), zero model record -> undefined. Provider-specific records never
 * merge into canonical capabilities.
 *
 * Request-lane helper: the source id comes from the owning-provider mapping
 * (`resolveMetadataSource`) and is used for request-adjacent serving
 * suggestions (e.g. reasoning effort menus) and connection-logo attribution.
 * Edit Model display never uses this helper; it uses
 * `resolveReferenceServingModel` below.
 */
export function resolveProviderServingEffort(
  sourceId: string | null | undefined,
  modelId: string | undefined | null,
  snapshot: ModelMetadataSnapshot | null | undefined
): string[] | undefined {
  const entry = resolveProviderServingModel(sourceId, modelId, snapshot)
  if (!entry || !Array.isArray(entry.effort) || entry.effort.length === 0) return undefined
  return entry.effort
}

// ---------------------------------------------------------------------------
// Model-centric reference serving (Edit Model display only)
// ---------------------------------------------------------------------------

/**
 * Model-centric reference serving entry for Edit Model display only.
 *
 * After canonical resolution, look inside `snapshot.providers[canonicalLab]`
 * only — never from the user's provider/API host. Ordered, fail-closed:
 * a. exact canonical full ID key (case-sensitive, trimmed);
 * b. exact canonical basename key (case-sensitive, trimmed);
 * c. exactly one trimmed case-sensitive display-name (`name`) equality with
 *    the canonical name;
 * d. if (c) has none, exactly one trimmed case-folded display-name equality.
 * Ambiguity (>1) at (c) or (d) is unknown (undefined); missing lab provider,
 * missing models map, or missing canonical name (for c/d) is unknown.
 * Never crosses providers, never fuzzy/substring matches, never uses
 * family/dates/limits as identity, and never affects request semantics.
 * Never throws.
 */
export interface ReferenceServingRecord {
  /** Key of the chosen record inside `snapshot.providers[lab].models`. */
  servingKey: string
  /** Canonical lab (source id) whose table supplied the record. */
  lab: string
  entry: NormalizedProviderServingModel
}

export function resolveReferenceServingModel(
  canonicalId: string | undefined | null,
  snapshot: ModelMetadataSnapshot | null | undefined,
  canonicalName?: string | null,
  variantServingId?: string | null
): NormalizedProviderServingModel | undefined {
  return resolveReferenceServingRecord(canonicalId, snapshot, canonicalName, variantServingId)?.entry
}

export function resolveReferenceServingRecord(
  canonicalId: string | undefined | null,
  snapshot: ModelMetadataSnapshot | null | undefined,
  canonicalName?: string | null,
  variantServingId?: string | null
): ReferenceServingRecord | undefined {
  if (typeof canonicalId !== 'string') return undefined
  const canonicalKey = canonicalId.trim()
  if (!canonicalKey || !isSafeMetadataKey(canonicalKey)) return undefined
  if (!snapshot || typeof snapshot !== 'object') return undefined
  const lab = labOf(canonicalKey)
  if (!lab || !isSafeMetadataKey(lab)) return undefined
  const providers = (snapshot as { providers?: unknown }).providers
  if (!providers || typeof providers !== 'object') return undefined
  const source = (providers as Record<string, unknown>)[lab]
  if (!source || typeof source !== 'object') return undefined
  const models = (source as { models?: unknown }).models
  if (!models || typeof models !== 'object') return undefined
  const table = models as Record<string, unknown>

  // (0) Variant's own record (explicit serving-alias display only): when the
  // caller confirms a canonical via an explicit serving alias, the variant
  // serving record inside the canonical lab is the only reference record;
  // the base model's record must never be relabelled as the variant's own
  // price/limits. Exact variant key first, then a unique basename match
  // inside this lab table. Absent or ambiguous here fails closed without
  // falling back to the base record below.
  if (typeof variantServingId === 'string' && variantServingId.trim().length > 0) {
    const variantKey = variantServingId.trim()
    if (!isSafeMetadataKey(variantKey)) return undefined
    const exactVariant = table[variantKey]
    if (exactVariant && typeof exactVariant === 'object')
      return { servingKey: variantKey, lab, entry: exactVariant as NormalizedProviderServingModel }
    const variantBasename = basenameOf(variantKey)
    const basenameMatches = Object.entries(table).filter(
      ([servingKey, entry]) =>
        isSafeMetadataKey(servingKey) &&
        basenameOf(servingKey) === variantBasename &&
        !!entry &&
        typeof entry === 'object'
    )
    if (basenameMatches.length === 1)
      return { servingKey: basenameMatches[0][0], lab, entry: basenameMatches[0][1] as NormalizedProviderServingModel }
    return undefined
  }

  // (a) exact canonical full ID key.
  if (isSafeMetadataKey(canonicalKey)) {
    const exact = table[canonicalKey]
    if (exact && typeof exact === 'object')
      return { servingKey: canonicalKey, lab, entry: exact as NormalizedProviderServingModel }
  }

  // (b) exact canonical basename key.
  const basename = basenameOf(canonicalKey)
  if (basename && basename !== canonicalKey && isSafeMetadataKey(basename)) {
    const byBasename = table[basename]
    if (byBasename && typeof byBasename === 'object')
      return { servingKey: basename, lab, entry: byBasename as NormalizedProviderServingModel }
  }

  // Resolve the canonical display name for (c)/(d): explicit arg wins,
  // otherwise the canonical entry's own `name`.
  let displayName: string | undefined
  if (typeof canonicalName === 'string' && canonicalName.trim().length > 0) {
    displayName = canonicalName.trim()
  } else {
    const canonicalEntry = (snapshot.models as Record<string, unknown> | undefined)?.[canonicalKey]
    const rawName =
      canonicalEntry && typeof canonicalEntry === 'object' ? (canonicalEntry as { name?: unknown }).name : undefined
    if (typeof rawName === 'string' && rawName.trim().length > 0) displayName = rawName.trim()
  }
  if (!displayName) return undefined

  const entries = Object.entries(table).filter(
    (entry): entry is [string, NormalizedProviderServingModel] =>
      isSafeMetadataKey(entry[0]) && !!entry[1] && typeof entry[1] === 'object'
  )
  if (entries.length === 0) return undefined

  // (c) exactly one trimmed case-sensitive display-name equality.
  const exactName = entries.filter(([, entry]) => typeof entry.name === 'string' && entry.name.trim() === displayName)
  if (exactName.length === 1) return { servingKey: exactName[0][0], lab, entry: exactName[0][1] }
  if (exactName.length > 1) return undefined

  // (d) exactly one trimmed case-folded display-name equality.
  const folded = displayName.toLowerCase()
  const foldedName = entries.filter(
    ([, entry]) => typeof entry.name === 'string' && entry.name.trim().toLowerCase() === folded
  )
  if (foldedName.length === 1) return { servingKey: foldedName[0][0], lab, entry: foldedName[0][1] }
  return undefined
}

// ---------------------------------------------------------------------------
// Display-only official serving-ID reverse association (Edit Model display)
// ---------------------------------------------------------------------------

interface DisplayReverseIndex {
  servingKeyToSources: ReadonlyMap<string, ReadonlyArray<{ sourceId: string; entry: NormalizedProviderServingModel }>>
  /** Serving entries by basename of their serving key (bare-query alias lookup). */
  servingBasenameToSources: ReadonlyMap<
    string,
    ReadonlyArray<{ sourceId: string; servingKey: string; entry: NormalizedProviderServingModel }>
  >
  canonicalByLab: ReadonlyMap<string, ReadonlyArray<{ canonicalId: string; entry: NormalizedModelMetadata }>>
}

function buildDisplayReverseIndex(snapshot: ModelMetadataSnapshot): DisplayReverseIndex {
  const servingKeyToSources = new Map<string, Array<{ sourceId: string; entry: NormalizedProviderServingModel }>>()
  const servingBasenameToSources = new Map<
    string,
    Array<{ sourceId: string; servingKey: string; entry: NormalizedProviderServingModel }>
  >()
  const canonicalByLab = new Map<string, Array<{ canonicalId: string; entry: NormalizedModelMetadata }>>()
  const providers = (snapshot as { providers?: unknown }).providers
  if (providers && typeof providers === 'object') {
    for (const [sourceId, sourceRaw] of Object.entries(providers as Record<string, unknown>)) {
      if (!isSafeMetadataKey(sourceId) || !sourceRaw || typeof sourceRaw !== 'object') continue
      const models = (sourceRaw as { models?: unknown }).models
      if (!models || typeof models !== 'object') continue
      for (const [servingKey, entryRaw] of Object.entries(models as Record<string, unknown>)) {
        if (!isSafeMetadataKey(servingKey) || !entryRaw || typeof entryRaw !== 'object') continue
        const bucket = servingKeyToSources.get(servingKey)
        const record = { sourceId, entry: entryRaw as NormalizedProviderServingModel }
        if (bucket) bucket.push(record)
        else servingKeyToSources.set(servingKey, [record])
        const basename = basenameOf(servingKey)
        const basenameBucket = servingBasenameToSources.get(basename)
        const basenameRecord = { sourceId, servingKey, entry: entryRaw as NormalizedProviderServingModel }
        if (basenameBucket) basenameBucket.push(basenameRecord)
        else servingBasenameToSources.set(basename, [basenameRecord])
      }
    }
  }
  const models = (snapshot as { models?: unknown }).models
  if (models && typeof models === 'object') {
    for (const [canonicalId, entryRaw] of Object.entries(models as Record<string, unknown>)) {
      if (!isSafeMetadataKey(canonicalId) || !entryRaw || typeof entryRaw !== 'object') continue
      const lab = labOf(canonicalId)
      if (!lab || !isSafeMetadataKey(lab)) continue
      const bucket = canonicalByLab.get(lab)
      const record = { canonicalId, entry: entryRaw as NormalizedModelMetadata }
      if (bucket) (bucket as Array<{ canonicalId: string; entry: NormalizedModelMetadata }>).push(record)
      else canonicalByLab.set(lab, [record])
    }
  }
  return { servingKeyToSources, servingBasenameToSources, canonicalByLab }
}

/** Reverse-index cache: built once per snapshot object, never scanned per render. */
const displayReverseIndexCache = new WeakMap<object, DisplayReverseIndex>()

function getDisplayReverseIndex(snapshot: ModelMetadataSnapshot | null | undefined): DisplayReverseIndex | null {
  if (!snapshot || typeof snapshot !== 'object') return null
  const cached = displayReverseIndexCache.get(snapshot)
  if (cached) return cached
  const built = buildDisplayReverseIndex(snapshot)
  displayReverseIndexCache.set(snapshot, built)
  return built
}

/**
 * Display-only reverse association from an official provider-serving ID to
 * its canonical entry.
 *
 * A legitimate provider-serving ID may differ textually from the canonical
 * knowledge ID (e.g. DeepSeek official API's current serving ID
 * `deepseek-flash` vs models.dev canonical knowledge ID
 * `deepseek/deepseek-v4.1-flash`). This helper recovers the canonical entry
 * for display enrichment only — it never rewrites the request `Model.id`,
 * never reads the user connection/provider/apiHost, and never uses the
 * editable `Model.name`/`group`.
 *
 * Bounded, fail-closed (candidate-after-same-lab):
 * - Find every provider source containing the exact trimmed case-sensitive
 *   serving key (prototype-safe). Zero sources fail closed.
 * - For each such source independently, take that source's upstream serving
 *   record's normalized upstream `name` (trimmed, non-empty; missing/blank
 *   yields no candidate for that source) and look only among canonical
 *   models whose `labOf(canonicalId)` equals that source id:
 *   exactly one trimmed case-sensitive canonical name -> candidate for that
 *   source; more than one exact -> that source contributes no candidate and
 *   must not fall through to folded; when none exact, exactly one trimmed
 *   case-folded name -> candidate; otherwise no candidate.
 * - Deduplicate candidates by canonicalId and require exactly one final
 *   canonical candidate. Zero or multiple fail closed.
 * Never fuzzy/substring/family/date/limit matching, never route-suffix
 * stripping, never a preferred-source list, never first-candidate truncation.
 * Never throws.
 */
export function resolveCanonicalViaOfficialServingId(
  servingId: string | undefined | null,
  snapshot: ModelMetadataSnapshot | null | undefined
): CanonicalModelResolution | undefined {
  if (typeof servingId !== 'string') return undefined
  const key = servingId.trim()
  if (!key || !isSafeMetadataKey(key)) return undefined
  if (!snapshot || typeof snapshot !== 'object') return undefined
  const index = getDisplayReverseIndex(snapshot)
  if (!index) return undefined
  const sources = index.servingKeyToSources.get(key)
  if (!sources || sources.length === 0) return undefined
  const finalById = new Map<string, CanonicalModelResolution>()
  for (const { sourceId, entry: servingEntry } of sources) {
    if (!sourceId || !isSafeMetadataKey(sourceId)) continue
    const upstreamNameRaw = (servingEntry as { name?: unknown }).name
    if (typeof upstreamNameRaw !== 'string') continue
    const upstreamName = upstreamNameRaw.trim()
    if (!upstreamName) continue
    const candidates = index.canonicalByLab.get(sourceId)
    if (!candidates || candidates.length === 0) continue
    const exact = candidates.filter(
      (candidate) => typeof candidate.entry.name === 'string' && candidate.entry.name.trim() === upstreamName
    )
    if (exact.length === 1) {
      const match = exact[0]
      if (!finalById.has(match.canonicalId)) {
        finalById.set(match.canonicalId, {
          entry: match.entry,
          canonicalId: match.canonicalId,
          lab: labOf(match.canonicalId)
        })
      }
      continue
    }
    // Exact-name ambiguity for this source fails closed for this source and
    // must not fall through to the folded pass.
    if (exact.length > 1) continue
    const folded = upstreamName.toLowerCase()
    const foldedMatches = candidates.filter(
      (candidate) => typeof candidate.entry.name === 'string' && candidate.entry.name.trim().toLowerCase() === folded
    )
    if (foldedMatches.length === 1) {
      const match = foldedMatches[0]
      if (!finalById.has(match.canonicalId)) {
        finalById.set(match.canonicalId, {
          entry: match.entry,
          canonicalId: match.canonicalId,
          lab: labOf(match.canonicalId)
        })
      }
    }
  }
  if (finalById.size !== 1) return undefined
  return [...finalById.values()][0]
}

/**
 * How a display canonical was found. `candidate-suffix-stripped` is the only
 * unconfirmed kind: shared resolution itself supplies only the candidate
 * entry/id here; renderers may project that entry (with the candidate base
 * reference, including its same-record price) for display only, but it must
 * never supply strict capability facts, authoritative serving, or request
 * identity.
 */
export type DisplayCanonicalMatchKind =
  | 'direct'
  | 'explicit-canonical-model-id'
  | 'official-serving-name'
  | 'candidate-suffix-stripped'

export interface DisplayCanonicalResolution extends CanonicalModelResolution {
  matchKind: DisplayCanonicalMatchKind
  /** False only for the single-step suffix candidate. */
  confirmed: boolean
  /**
   * Serving key that carried the explicit `canonical_model_id` evidence
   * (exact query key, the remainder after a known provider-source prefix, a
   * complete namespace-bearing serving key after one routing prefix, or a
   * namespace-guarded namespaced serving key), when unambiguous.
   * Callers pass this — not an arbitrarily split query — as the variant
   * serving id for the canonical-lab reference lookup. Absent otherwise.
   */
  servingKey?: string
  /**
   * Source-qualified id of the catalog serving record that carried the
   * explicit evidence: precise (exact / known-source) evidence wins when it
   * identifies exactly one qualified record; basename-only evidence counts
   * only when it alone identifies exactly one. The serving key as-is when it
   * already contains `/` (never double-prefixed), otherwise
   * `<sourceId>/<servingKey>`. Display identifier only.
   */
  servingQualifiedId?: string
  /**
   * Provider source that carries the exact `servingKey` evidence, when the
   * selected pair is unambiguous (one precise source+key pair, or one
   * basename-only pair when no precise pair exists). Together with
   * `servingKey` it names
   * `snapshot.providers[servingSourceId].models[servingKey]` for display-only
   * effective-reference selection. Absent otherwise.
   */
  servingSourceId?: string
}

function explicitCanonicalModelIdOf(entry: NormalizedProviderServingModel): string | undefined {
  const raw = entry.canonicalModelId ?? (entry as { canonical_model_id?: unknown }).canonical_model_id
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 && isSafeMetadataKey(trimmed) ? trimmed : undefined
}

type ExplicitResolution =
  | { status: 'confirmed'; resolution: DisplayCanonicalResolution }
  | { status: 'blocked' }
  | { status: 'none' }

/**
 * Display-only explicit serving-alias resolution via the upstream published
 * `canonical_model_id` field (taken verbatim, trimmed only — normalization
 * never strips `:free`, `-contributor`, or any other suffix to invent the
 * mapping, and runtime snapshots carrying the raw snake-case key are read
 * the same way). Eligible serving records, in one query algorithm:
 * (1) serving key exactly equals the query;
 * (2) known-source join — a split of the query at a `/` whose prefix is
 * exactly a provider source id present in the snapshot and whose complete
 * remainder is exactly a serving key in that source (the remainder is the
 * serving key handed to the canonical-lab variant lookup — an arbitrary
 * prefix split whose prefix is not a known source, or whose remainder is
 * not in that source, never confirms);
 * (2b) exact-tail evidence — one routing prefix (any single segment before
 * the first `/`) followed by a complete namespace-bearing serving key that
 * exists verbatim in some source (indexed exact-key lookup, no scan). This
 * confirms canonical identity only: it never qualifies a (source, key) pair
 * for reference-record selection, so multiple sources claiming the same
 * canonical fall back to the canonical-lab reference instead of whichever
 * source iterates first. A bare remainder never qualifies here, so
 * `wronglab/model` cannot adopt `lab/model`;
 * (3) for a bare or namespace-matching query, a namespaced serving key
 * whose basename equals the query basename.
 * A basename-only record is trusted only when its namespace (if any) matches
 * the canonical lab it claims, so cross-directory basename collisions cannot
 * confirm. All distinct explicit values must agree on exactly one canonical
 * id that verifies against `snapshot.models`; multiple distinct values, or a
 * single value that does not verify, block every later display path
 * (fail-closed: no name join and no candidate may override explicit
 * evidence, and no other source's record may silently relabel pricing).
 * Records without the field are simply not explicit evidence.
 * Never throws.
 */
function resolveCanonicalViaExplicitServingAlias(
  queryKey: string,
  snapshot: ModelMetadataSnapshot,
  index: DisplayReverseIndex
): ExplicitResolution {
  const models = (snapshot as { models?: unknown }).models as Record<string, unknown> | undefined
  if (!models || typeof models !== 'object') return { status: 'none' }
  const queryBasename = basenameOf(queryKey)
  const queryLab = labOf(queryKey)
  const distinct = new Set<string>()
  const preciseServingKeys = new Set<string>()
  const tailServingKeys = new Set<string>()
  const basenameServingKeys = new Set<string>()
  const preciseQualifiedIds = new Set<string>()
  const basenameQualifiedIds = new Set<string>()
  // Exact (source, serving key) pairs, kept separately from the key/id sets
  // so a display consumer can select the exact provider record only when the
  // pair itself is unambiguous. Tail evidence deliberately never enters
  // these pair/qualified sets: it confirms identity only.
  const precisePairs = new Map<string, { sourceId: string; servingKey: string }>()
  const basenamePairs = new Map<string, { sourceId: string; servingKey: string }>()
  const consider = (
    sourceId: string,
    servingKey: string,
    entry: NormalizedProviderServingModel,
    kind: 'precise' | 'basename' | 'tail'
  ): void => {
    const canonicalId = explicitCanonicalModelIdOf(entry)
    if (!canonicalId) return
    if (kind === 'basename') {
      // Basename-only alias: preserve namespace signals on both sides.
      if (queryLab && labOf(servingKey) !== queryLab) return
      const servingLab = labOf(servingKey)
      if (servingLab && servingLab !== labOf(canonicalId)) return
      basenameServingKeys.add(servingKey)
    } else if (kind === 'tail') {
      tailServingKeys.add(servingKey)
    } else {
      preciseServingKeys.add(servingKey)
    }
    distinct.add(canonicalId)
    if (kind === 'tail') return
    // Qualified record id: a serving key already containing `/` is a full
    // id and is used as-is (never double-prefixed); a bare key is qualified
    // by the source that actually carries the record. Precise and basename
    // evidence are tracked separately so precise evidence can win below.
    const qualifiedId = servingKey.includes('/') ? servingKey : `${sourceId}/${servingKey}`
    if (kind === 'precise') preciseQualifiedIds.add(qualifiedId)
    else basenameQualifiedIds.add(qualifiedId)
    const pairKey = sourceId + '\u0000' + servingKey
    if (kind === 'precise') precisePairs.set(pairKey, { sourceId, servingKey })
    else basenamePairs.set(pairKey, { sourceId, servingKey })
  }
  // (1) Exact serving key.
  for (const { sourceId, entry } of index.servingKeyToSources.get(queryKey) ?? [])
    consider(sourceId, queryKey, entry, 'precise')
  // (2) Known provider source + complete remaining serving key.
  for (let slash = queryKey.indexOf('/'); slash >= 0; slash = queryKey.indexOf('/', slash + 1)) {
    const sourceId = queryKey.slice(0, slash)
    const remainder = queryKey.slice(slash + 1)
    if (!sourceId || !remainder || !isSafeMetadataKey(remainder)) continue
    for (const record of index.servingKeyToSources.get(remainder) ?? []) {
      if (record.sourceId === sourceId) consider(sourceId, remainder, record.entry, 'precise')
    }
  }
  // (2b) One routing prefix + complete namespace-bearing serving key (exact
  // tail). Indexed exact-key lookup of the remainder after the first `/`
  // only; a bare remainder never qualifies, and no source iteration order
  // can select a record from this tier.
  const firstSlash = queryKey.indexOf('/')
  if (firstSlash > 0) {
    const remainder = queryKey.slice(firstSlash + 1)
    if (remainder.includes('/') && isSafeMetadataKey(remainder)) {
      for (const record of index.servingKeyToSources.get(remainder) ?? [])
        consider(record.sourceId, remainder, record.entry, 'tail')
    }
  }
  // (3) Namespace-guarded basename serving key.
  if (queryBasename && isSafeMetadataKey(queryBasename)) {
    for (const record of index.servingBasenameToSources.get(queryBasename) ?? []) {
      if (record.servingKey === queryKey) continue
      consider(record.sourceId, record.servingKey, record.entry, 'basename')
    }
  }
  if (distinct.size === 0) return { status: 'none' }
  if (distinct.size > 1) return { status: 'blocked' }
  const canonicalId = [...distinct][0]
  const canonicalEntry = models[canonicalId]
  if (!canonicalEntry || typeof canonicalEntry !== 'object') return { status: 'blocked' }
  // The variant lookup key is trustworthy only when unambiguous: precise
  // (exact / known-source) evidence wins, then exact-tail evidence, then
  // basename evidence only when it alone carries exactly one serving key.
  // Callers fall back to the full query id when this stays undefined — the
  // fail-closed variant lookup then still cannot substitute the base record.
  const servingKey =
    preciseServingKeys.size === 1
      ? [...preciseServingKeys][0]
      : preciseServingKeys.size === 0 && tailServingKeys.size === 1
        ? [...tailServingKeys][0]
        : preciseServingKeys.size === 0 && tailServingKeys.size === 0 && basenameServingKeys.size === 1
          ? [...basenameServingKeys][0]
          : undefined
  // The qualified record id follows the same precedence: exactly one
  // precise qualified record wins; basename-only evidence identifies a
  // record only when it alone carries exactly one qualified id.
  const servingQualifiedId =
    preciseQualifiedIds.size === 1
      ? [...preciseQualifiedIds][0]
      : preciseQualifiedIds.size === 0 && basenameQualifiedIds.size === 1
        ? [...basenameQualifiedIds][0]
        : undefined
  // Exact (source, key) pair: a single precise pair wins; basename-only
  // evidence names a pair only when no precise pair exists and exactly one
  // basename pair is present. Consumers use it verbatim or not at all.
  const pair =
    precisePairs.size === 1
      ? [...precisePairs.values()][0]
      : precisePairs.size === 0 && basenamePairs.size === 1
        ? [...basenamePairs.values()][0]
        : undefined
  return {
    status: 'confirmed',
    resolution: {
      entry: canonicalEntry as NormalizedModelMetadata,
      canonicalId,
      lab: labOf(canonicalId),
      matchKind: 'explicit-canonical-model-id',
      confirmed: true,
      ...(servingKey ? { servingKey } : {}),
      ...(servingQualifiedId ? { servingQualifiedId } : {}),
      ...(pair ? { servingSourceId: pair.sourceId } : {})
    }
  }
}

/**
 * Display-only exact provider record for a confirmed explicit serving alias:
 * `snapshot.providers[resolution.servingSourceId].models[resolution.servingKey]`.
 * Returns undefined unless the resolver proved both halves of the pair and
 * the record exists; it never falls back to another source or key. The
 * canonical lab is not consulted here, and strict/request/reference-serving
 * resolution never reads the result.
 */
export function resolveExplicitServingRecord(
  resolution: Pick<DisplayCanonicalResolution, 'servingSourceId' | 'servingKey'> | null | undefined,
  snapshot: ModelMetadataSnapshot | null | undefined
): ReferenceServingRecord | undefined {
  const sourceId = resolution?.servingSourceId?.trim()
  const servingKey = resolution?.servingKey?.trim()
  if (!sourceId || !servingKey) return undefined
  if (!isSafeMetadataKey(sourceId) || !isSafeMetadataKey(servingKey)) return undefined
  const providers = (snapshot as { providers?: unknown } | null | undefined)?.providers
  if (!providers || typeof providers !== 'object') return undefined
  const provider = (providers as Record<string, unknown>)[sourceId]
  if (!provider || typeof provider !== 'object') return undefined
  const models = (provider as { models?: unknown }).models
  if (!models || typeof models !== 'object') return undefined
  const entry = (models as Record<string, unknown>)[servingKey]
  if (!entry || typeof entry !== 'object') return undefined
  return { servingKey, lab: sourceId, entry: entry as NormalizedProviderServingModel }
}

/**
 * Final display-only fallback (unconfirmed): strip exactly one trailing
 * `-` followed by pure ASCII letters, then look the stripped form up by
 * exact canonical full id, else by unique canonical basename. Single step
 * only: no recursion, no `:free`-style separators, no fuzzy matching. Shared
 * resolution returns only the candidate entry/id (`confirmed=false`); the
 * renderer display projection may show that entry's full reference facts
 * (including its price, never as authoritative serving) but strict capability
 * resolution, request identity, and aiCore must never read it. Never throws.
 */
function resolveCandidateCanonical(
  queryKey: string,
  snapshot: ModelMetadataSnapshot
): DisplayCanonicalResolution | undefined {
  const strippedMatch = /^(.+)-[A-Za-z]+$/.exec(queryKey)
  if (!strippedMatch) return undefined
  const stripped = strippedMatch[1].trim()
  if (!stripped || !isSafeMetadataKey(stripped)) return undefined
  const models = (snapshot as { models?: unknown }).models as Record<string, unknown> | undefined
  if (!models || typeof models !== 'object') return undefined
  const exact = models[stripped]
  if (exact && typeof exact === 'object') {
    return {
      entry: exact as NormalizedModelMetadata,
      canonicalId: stripped,
      lab: labOf(stripped),
      matchKind: 'candidate-suffix-stripped',
      confirmed: false
    }
  }
  const canonicalIndex = getCanonicalModelIndex(snapshot)
  const basename = basenameOf(stripped)
  const candidates = basename ? canonicalIndex?.basenameToIds.get(basename) : undefined
  if (!candidates || candidates.length !== 1) return undefined
  const canonicalId = candidates[0]
  const entry = models[canonicalId]
  if (!entry || typeof entry !== 'object') return undefined
  return {
    entry: entry as NormalizedModelMetadata,
    canonicalId,
    lab: labOf(canonicalId),
    matchKind: 'candidate-suffix-stripped',
    confirmed: false
  }
}

/**
 * Display-only canonical resolution for the Edit Model UI, in order:
 * direct canonical contract (unchanged) -> explicit upstream
 * `canonical_model_id` serving alias (exact serving key, known-source +
 * complete remainder serving-key join, one-routing-prefix exact-tail
 * identity evidence, then unique namespace-guarded namespaced-basename
 * serving key; conflicting or unverifiable explicit evidence blocks all
 * later paths) -> bounded official serving-ID name reverse association ->
 * single-step suffix candidate (unconfirmed). The
 * candidate never affects requests, aiCore, provider selection, reasoning
 * request encoding, connection logos, or strict capability resolution.
 * Never throws.
 */
export function resolveDisplayCanonicalModel(
  query: string | undefined | null,
  snapshot: ModelMetadataSnapshot | null | undefined
): DisplayCanonicalResolution | undefined {
  try {
    if (typeof query !== 'string') return undefined
    const queryKey = query.trim()
    if (!queryKey || !isSafeMetadataKey(queryKey)) return undefined
    if (!snapshot || typeof snapshot !== 'object') return undefined
    const direct = resolveCanonicalModel(queryKey, snapshot)
    if (direct) return { ...direct, matchKind: 'direct', confirmed: true }
    const index = getDisplayReverseIndex(snapshot)
    if (index) {
      const explicit = resolveCanonicalViaExplicitServingAlias(queryKey, snapshot, index)
      if (explicit.status === 'confirmed') return explicit.resolution
      if (explicit.status === 'blocked') return undefined
    }
    const viaName = resolveCanonicalViaOfficialServingId(queryKey, snapshot)
    if (viaName) return { ...viaName, matchKind: 'official-serving-name', confirmed: true }
    return resolveCandidateCanonical(queryKey, snapshot)
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Canonical matching contract (model identity — no provider attribution)
// ---------------------------------------------------------------------------

/**
 * Canonical model resolution over the `models.json` snapshot.
 *
 * Matching contract (fail closed, in order):
 * - The query is normalized only by trimming. Empty or unsafe queries are
 *   unknown.
 * - Tier 1: exact case-sensitive full canonical model id match.
 * - Tier 2: exact case-sensitive basename (substring after the final `/`)
 *   match, only when exactly one canonical model carries that basename.
 * - Tier 3: case-folded full id or basename match, only when the folded key
 *   identifies exactly one canonical model and creates no ambiguity.
 *
 * Never: stripping route suffixes such as `:thinking`, inferring versions,
 * prefix/partial similarity matching, or selecting the first candidate.
 * Identity never uses the API URL, `group`, editable `name`, provider brand
 * id, or `owned_by` — the caller passes the model id only.
 */
export interface CanonicalModelResolution {
  entry: NormalizedModelMetadata
  /** Exact canonical id (the `models.json` record key). */
  canonicalId: string
  /** Lab prefix (substring before the first `/`) driving model-brand logos. */
  lab: string
}

interface CanonicalModelIndex {
  byId: ReadonlySet<string>
  basenameToIds: ReadonlyMap<string, readonly string[]>
  foldedToIds: ReadonlyMap<string, readonly string[]>
}

function basenameOf(canonicalId: string): string {
  const slash = canonicalId.lastIndexOf('/')
  return slash >= 0 ? canonicalId.slice(slash + 1) : canonicalId
}

function labOf(canonicalId: string): string {
  const slash = canonicalId.indexOf('/')
  return slash > 0 ? canonicalId.slice(0, slash) : ''
}

function buildCanonicalModelIndex(models: Record<string, NormalizedModelMetadata>): CanonicalModelIndex {
  const byId = new Set<string>()
  const basenameToIds = new Map<string, string[]>()
  const foldedToIds = new Map<string, string[]>()
  for (const canonicalId of Object.keys(models)) {
    byId.add(canonicalId)
    const basename = basenameOf(canonicalId)
    const bucket = basenameToIds.get(basename)
    if (bucket) bucket.push(canonicalId)
    else basenameToIds.set(basename, [canonicalId])
    const foldedId = canonicalId.toLowerCase()
    const foldedBucket = foldedToIds.get(foldedId)
    if (foldedBucket) {
      if (!foldedBucket.includes(canonicalId)) foldedBucket.push(canonicalId)
    } else {
      foldedToIds.set(foldedId, [canonicalId])
    }
    const foldedBasename = basename.toLowerCase()
    if (foldedBasename !== foldedId) {
      const foldedBaseBucket = foldedToIds.get(foldedBasename)
      if (foldedBaseBucket) {
        if (!foldedBaseBucket.includes(canonicalId)) foldedBaseBucket.push(canonicalId)
      } else {
        foldedToIds.set(foldedBasename, [canonicalId])
      }
    }
  }
  return { byId, basenameToIds, foldedToIds }
}

/** Index cache: built once per snapshot object, never scanned per render. */
const canonicalIndexCache = new WeakMap<object, CanonicalModelIndex>()

export function getCanonicalModelIndex(snapshot: ModelMetadataSnapshot | null | undefined): CanonicalModelIndex | null {
  if (!snapshot || typeof snapshot !== 'object') return null
  const models = (snapshot as { models?: unknown }).models
  if (!models || typeof models !== 'object') return null
  const cached = canonicalIndexCache.get(snapshot)
  if (cached) return cached
  const built = buildCanonicalModelIndex(models as Record<string, NormalizedModelMetadata>)
  canonicalIndexCache.set(snapshot, built)
  return built
}

/**
 * Resolve a user/proxy model id to its canonical entry. Returns undefined
 * for unknown, ambiguous, or malformed queries. Never throws.
 */
export function resolveCanonicalModel(
  query: string | undefined | null,
  snapshot: ModelMetadataSnapshot | null | undefined
): CanonicalModelResolution | undefined {
  if (typeof query !== 'string') return undefined
  const key = query.trim()
  if (!key || !isSafeMetadataKey(key)) return undefined
  if (!snapshot || typeof snapshot !== 'object') return undefined
  const models = snapshot.models
  if (!models || typeof models !== 'object') return undefined

  // Tier 1: exact case-sensitive full canonical id.
  if (isSafeMetadataKey(key)) {
    const exact = (models as Record<string, unknown>)[key]
    if (exact && typeof exact === 'object') {
      return { entry: exact as NormalizedModelMetadata, canonicalId: key, lab: labOf(key) }
    }
  }

  const index = getCanonicalModelIndex(snapshot)
  if (!index) return undefined

  // Tier 2: exact case-sensitive basename, only when unique.
  const basename = basenameOf(key)
  if (basename && isSafeMetadataKey(basename)) {
    const candidates = index.basenameToIds.get(basename)
    if (candidates && candidates.length === 1) {
      const canonicalId = candidates[0]
      const entry = models[canonicalId]
      if (entry && typeof entry === 'object') {
        return { entry, canonicalId, lab: labOf(canonicalId) }
      }
    }
  }

  // Tier 3: case-folded full id or basename, only when unambiguous: the
  // folded full query and the folded basename each identify candidates and
  // their union must be exactly one canonical model.
  const folded = key.toLowerCase()
  if (!folded || !isSafeMetadataKey(folded)) return undefined
  const foldedBasename = basenameOf(key).toLowerCase()
  const foldedCandidates = new Set<string>([
    ...(index.foldedToIds.get(folded) ?? []),
    ...(foldedBasename !== folded ? (index.foldedToIds.get(foldedBasename) ?? []) : [])
  ])
  if (foldedCandidates.size === 1) {
    const canonicalId = [...foldedCandidates][0]
    if (!isSafeMetadataKey(canonicalId)) return undefined
    const entry = models[canonicalId]
    if (entry && typeof entry === 'object') {
      return { entry, canonicalId, lab: labOf(canonicalId) }
    }
  }
  return undefined
}

/**
 * Distinct canonical labs (id prefixes) in a snapshot, for the Main logo
 * admission gate alongside provider source ids. Unsafe entries are excluded;
 * the result never invents a logo key.
 */
export function getCanonicalLabs(snapshot: ModelMetadataSnapshot | null | undefined): string[] {
  if (!snapshot || typeof snapshot !== 'object') return []
  const models = snapshot.models
  if (!models || typeof models !== 'object') return []
  const labs = new Set<string>()
  for (const canonicalId of Object.keys(models)) {
    const lab = labOf(canonicalId)
    if (lab && isSafeMetadataKey(lab)) labs.add(lab)
  }
  return [...labs]
}
