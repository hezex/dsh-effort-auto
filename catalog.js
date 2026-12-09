/**
 * Public model-capability catalog for reasoning levels.
 *
 * No provider API exposes a portable "which reasoning efforts does this model
 * accept" field, so the plugin reads two maintained catalogs that aggregate
 * official model metadata:
 *
 *   * models.dev  — `reasoning_options[].values` for thousands of models;
 *   * OpenRouter — `reasoning.supported_efforts` for routed models.
 *
 * The catalog is cached on disk, so a later start needs no network. A failed
 * refresh keeps the previous cache and is reported in the status file.
 *
 * @module dsh-effort-auto/catalog
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Levels pi-ai accepts as `reasoningEfforts` keys, in escalation order. */
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Vendors whose catalog entry describes the model itself rather than one gateway's limits. */
const CANONICAL_PROVIDERS = new Set([
  'anthropic', 'alibaba', 'deepseek', 'google', 'google-vertex', 'meta', 'mistral',
  'moonshotai', 'openai', 'xai', 'zhipuai',
])

/** Cache format version; an older cache is ignored instead of migrated. */
const CACHE_VERSION = 1

/** Remote sources, most authoritative first. */
const SOURCES = [
  { name: 'models.dev', url: 'https://models.dev/api.json', parse: parseModelsDev },
  { name: 'openrouter', url: 'https://openrouter.ai/api/v1/models', parse: parseOpenRouter },
]

/**
 * One-line message for an unknown thrown value.
 * @param error - anything a fetch/parse rejected with.
 * @returns a short diagnostic.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Normalize one effort list to pi-ai's vocabulary.
 * `none` is pi-ai's `off`; unknown spellings are dropped.
 * @param values - catalog-provided effort names.
 * @returns ordered level ids, or undefined when none are usable.
 */
function normalizeEfforts(values) {
  if (!Array.isArray(values)) return undefined
  const found = new Set()
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const level = raw.trim().toLowerCase() === 'none' ? 'off' : raw.trim().toLowerCase()
    if (LEVELS.includes(level)) found.add(level)
  }
  const ordered = LEVELS.filter(level => found.has(level))
  return ordered.length > 0 ? ordered : undefined
}

/**
 * Read a models.dev entry's reasoning options.
 * A toggle-only or budget-token entry has no discrete effort levels.
 * @param options - `reasoning_options` from models.dev.
 * @returns effort level ids, or undefined.
 */
function levelsFromOptions(options) {
  if (!Array.isArray(options)) return undefined
  for (const option of options) {
    if (option === null || typeof option !== 'object') continue
    if (option.type !== 'effort') continue
    const levels = normalizeEfforts(option.values)
    if (levels !== undefined) return levels
  }
  return undefined
}

/**
 * Parse models.dev's provider -> models document.
 * @param document - parsed `https://models.dev/api.json`.
 * @returns catalog entries.
 */
function parseModelsDev(document) {
  const entries = []
  if (document === null || typeof document !== 'object') return entries
  for (const [providerKey, provider] of Object.entries(document)) {
    if (provider === null || typeof provider !== 'object' || provider.models === null || typeof provider.models !== 'object') continue
    for (const [modelKey, model] of Object.entries(provider.models)) {
      if (model === null || typeof model !== 'object') continue
      const id = typeof model.id === 'string' && model.id.length > 0 ? model.id : modelKey
      if (model.reasoning === false) {
        entries.push({ provider: providerKey, id, levels: [], nonReasoning: true, source: 'models.dev' })
        continue
      }
      if (model.reasoning !== true) continue
      const levels = levelsFromOptions(model.reasoning_options)
      if (levels !== undefined) entries.push({ provider: providerKey, id, levels, nonReasoning: false, source: 'models.dev' })
    }
  }
  return entries
}

/**
 * Parse OpenRouter's model list.
 * @param document - parsed `https://openrouter.ai/api/v1/models`.
 * @returns catalog entries.
 */
function parseOpenRouter(document) {
  const entries = []
  const list = Array.isArray(document?.data) ? document.data : []
  for (const model of list) {
    if (model === null || typeof model !== 'object' || typeof model.id !== 'string') continue
    const slash = model.id.indexOf('/')
    const provider = slash > 0 ? model.id.slice(0, slash) : 'openrouter'
    const id = slash > 0 ? model.id.slice(slash + 1) : model.id
    const levels = normalizeEfforts(model.reasoning?.supported_efforts)
    if (levels !== undefined) entries.push({ provider, id, levels, nonReasoning: false, source: 'openrouter' })
  }
  return entries
}

/**
 * Build the lookup indexes for one catalog snapshot.
 * @param entries - normalized catalog entries.
 * @param meta - fetch metadata (`fetchedAt`, `sources`, `errors`).
 * @returns the catalog snapshot.
 */
export function buildCatalog(entries, meta = {}) {
  const byExact = new Map()
  const byId = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.provider !== 'string' || typeof entry.id !== 'string') continue
    const provider = entry.provider.toLowerCase()
    const id = entry.id.toLowerCase()
    const normalized = {
      provider,
      id,
      levels: Array.isArray(entry.levels) ? entry.levels : [],
      nonReasoning: entry.nonReasoning === true,
      source: typeof entry.source === 'string' ? entry.source : 'catalog',
    }
    const key = `${provider}\u0000${id}`
    if (!byExact.has(key)) byExact.set(key, normalized)
    const bucket = byId.get(id)
    if (bucket === undefined) byId.set(id, [normalized])
    else bucket.push(normalized)
  }
  return {
    fetchedAt: Number(meta.fetchedAt) || 0,
    sources: Array.isArray(meta.sources) ? meta.sources : [],
    errors: Array.isArray(meta.errors) ? meta.errors : [],
    entries: [...byExact.values()],
    byExact,
    byId,
  }
}

/**
 * Look up one route/model pair.
 * Exact provider wins; otherwise a canonical vendor entry for the same model
 * id is used, so a gateway route still inherits the model's real capability.
 * @param catalog - snapshot from {@link buildCatalog} or {@link readCatalogCache}.
 * @param providerId - configured route key.
 * @param modelId - configured model id, with or without a `vendor/` prefix.
 * @returns the matching entry, or undefined.
 */
export function lookupCatalog(catalog, providerId, modelId) {
  if (catalog === undefined || catalog === null) return undefined
  if (!(catalog.byExact instanceof Map)) return undefined
  const provider = String(providerId).toLowerCase()
  const raw = String(modelId).toLowerCase()
  const bare = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  const exact = catalog.byExact.get(`${provider}\u0000${raw}`)
    ?? catalog.byExact.get(`${provider}\u0000${bare}`)
  if (exact !== undefined) return exact
  const candidates = catalog.byId.get(bare)
  if (!Array.isArray(candidates) || candidates.length === 0) return undefined
  return candidates.find(entry => entry.provider === provider)
    ?? candidates.find(entry => CANONICAL_PROVIDERS.has(entry.provider))
    ?? candidates[0]
}

/**
 * Read a cache file written by {@link writeCatalogCache}.
 * @param path - absolute cache path.
 * @returns the catalog snapshot, or undefined when absent/unreadable/stale-format.
 */
export function readCatalogCache(path) {
  try {
    const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
    const document = JSON.parse(text)
    if (document === null || typeof document !== 'object' || document.version !== CACHE_VERSION) return undefined
    return buildCatalog(document.entries, {
      fetchedAt: document.fetchedAt,
      sources: document.sources,
      errors: document.errors,
    })
  } catch {
    return undefined
  }
}

/**
 * Write a catalog snapshot atomically.
 * @param path - absolute cache path.
 * @param catalog - snapshot with `entries`, `fetchedAt`, `sources`, `errors`.
 */
export function writeCatalogCache(path, catalog) {
  const document = JSON.stringify({
    version: CACHE_VERSION,
    fetchedAt: catalog.fetchedAt,
    sources: catalog.sources,
    errors: catalog.errors,
    entries: catalog.entries,
  })
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.tmp`
  writeFileSync(temporary, `${document}\n`, 'utf8')
  renameSync(temporary, path)
}

/**
 * Fetch every source and merge entries; models.dev wins on duplicate keys.
 * @param options - fetch implementation and per-source timeout.
 * @returns a fresh catalog snapshot.
 * @throws When no source produced any entry.
 */
export async function fetchCatalog(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable in this runtime')
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 10000
  const errors = []
  const loaded = []
  const entries = []
  const seen = new Set()
  const results = await Promise.all(SOURCES.map(async (source) => {
    try {
      const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
      const response = await fetchImpl(source.url, {
        headers: { accept: 'application/json', 'user-agent': 'dsh-effort-auto' },
        ...signal === undefined ? {} : { signal },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return { name: source.name, entries: source.parse(await response.json()) }
    } catch (error) {
      errors.push(`${source.name}: ${messageOf(error)}`)
      return undefined
    }
  }))
  for (const result of results) {
    if (result === undefined) continue
    loaded.push(result.name)
    for (const entry of result.entries) {
      const key = `${String(entry.provider).toLowerCase()}\u0000${String(entry.id).toLowerCase()}`
      if (seen.has(key)) continue
      seen.add(key)
      entries.push(entry)
    }
  }
  if (entries.length === 0) throw new Error(errors.length > 0 ? errors.join('; ') : 'catalog returned no entries')
  return buildCatalog(entries, { fetchedAt: Date.now(), sources: loaded, errors })
}
