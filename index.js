/**
 * dsh-effort-auto — host half.
 *
 * Third-party pi-ai providers only offer reasoning-effort levels when their
 * model configuration declares `reasoningEfforts`. This plugin fills that
 * field for hand-declared models:
 *
 *   1. a model named explicitly in the manual file is authoritative;
 *   2. a public model catalog (models.dev / OpenRouter) supplies the model's
 *      official reasoning levels, cached on disk;
 *   3. otherwise the model's own provider already advertises levels for a
 *      sibling model (`claude-fable-5-1` -> `claude-fable-5-2`) — copied from
 *      the live adapter metadata, including adaptive-thinking compatibility;
 *   4. otherwise a well-known model family gets a conservative set of levels.
 *
 * The plugin never asks for credentials and never touches request payloads;
 * it only writes `reasoningEfforts` (and, when inferred, an adaptive-thinking
 * `compat` switch) into the existing `llm-pi-ai` provider configuration via
 * the settings service, so the native model menu renders its reasoning row.
 *
 * @module dsh-effort-auto
 */

import { readFileSync, renameSync, unwatchFile, watchFile, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fetchCatalog, lookupCatalog, readCatalogCache, writeCatalogCache } from './catalog.js'

export const name = 'dsh-effort-auto'
export const inject = ['llm', 'settings']

/** Reasoning levels the pi-ai schema accepts as `reasoningEfforts` keys, in escalation order. */
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Wire protocols of installed pi-ai providers whose routes serve one protocol. */
const PROVIDER_APIS = {
  anthropic: 'anthropic-messages',
  'amazon-bedrock': 'bedrock-converse-stream',
  azure: 'azure-openai-responses',
  deepseek: 'openai-completions',
  google: 'google-generative-ai',
  'google-vertex': 'google-vertex',
  mistral: 'mistral-conversations',
  openai: 'openai-responses',
}

/** Delay between a configuration change and the settled reconciliation. */
const DEBOUNCE_MS = 700

/** First-run retries while the Loader finishes mounting the settings entry. */
const STARTUP_DELAYS = [1200, 4000, 10000]

/**
 * Message text of an unknown thrown value.
 * @param error - anything a listener or service call rejected with.
 * @returns a one-line diagnostic without a stack.
 */
function messageOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Read the row config without a schema; every option has a documented default.
 * @param config - the row's `config` object from the profile patch.
 * @param home - DSH home directory used for default file locations.
 * @returns resolved options.
 */
function resolveOptions(config, home) {
  const input = config !== null && typeof config === 'object' ? config : {}
  const file = (value, fallback) => typeof value === 'string' && value.trim() !== '' ? value : fallback
  const positive = (value, fallback) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
  return {
    autoDetect: input.autoDetect !== false,
    inferFamilies: input.inferFamilies !== false,
    autoCompat: input.autoCompat !== false,
    autoFetch: input.autoFetch !== false,
    write: input.write !== false,
    levelsFile: file(input.levelsFile, join(home, 'effort-levels.json')),
    statusFile: file(input.statusFile, join(home, 'effort-levels-status.json')),
    cacheFile: file(input.cacheFile, join(home, 'effort-levels-cache.json')),
    cacheTtlHours: positive(input.cacheTtlHours, 24),
    fetchTimeoutMs: positive(input.fetchTimeoutMs, 10000),
  }
}

/**
 * Locate the wire protocol a route's hand-declared models speak.
 * @param providerId - route key.
 * @param provider - route configuration value.
 * @returns the protocol name, or undefined when the route does not say and is not a known single-protocol provider.
 */
function protocolOf(providerId, provider) {
  if (provider !== null && typeof provider === 'object' && typeof provider.api === 'string') return provider.api
  return PROVIDER_APIS[providerId]
}

/**
 * Read the configured `providers` map from a settings descriptor value.
 * @param value - descriptor value of the `llm-pi-ai` entry.
 * @returns the providers map, or an empty object.
 */
function providersOf(value) {
  if (value === null || typeof value !== 'object') return {}
  const providers = value.providers
  return providers !== null && typeof providers === 'object' ? providers : {}
}

/**
 * Level ids an exact model currently advertises.
 * @param info - resolved model metadata from the llm service.
 * @returns ordered level ids; empty when the model has no reasoning metadata.
 */
function advertisedLevels(info) {
  const efforts = info?.reasoning?.efforts
  if (!Array.isArray(efforts)) return []
  return efforts.map(effort => String(effort?.id ?? '')).filter(id => LEVELS.includes(id))
}

/**
 * Longest family stem shared by two model ids, cut at a `-`, `.`, or `_`
 * boundary. `claude-fable-5-2` and `claude-fable-5-1` share `claude-fable-5`;
 * `gpt-6.2-astra` and `gpt-6-astra` share `gpt-6`.
 * @param a - one model id.
 * @param b - another model id.
 * @returns the shared stem, or undefined when the ids are not siblings.
 */
function commonStem(a, b) {
  const left = a.toLowerCase().replace(/[._]+/g, '-')
  const right = b.toLowerCase().replace(/[._]+/g, '-')
  const limit = Math.min(left.length, right.length)
  let index = 0
  while (index < limit && left[index] === right[index]) index += 1
  if (index < 2) return undefined
  const prefix = left.slice(0, index)
  if (prefix === left || prefix === right) {
    return prefix.includes('-') ? prefix : undefined
  }
  const cut = prefix.lastIndexOf('-')
  if (cut <= 0) return undefined
  const stem = prefix.slice(0, cut)
  return stem.includes('-') ? stem : undefined
}

/**
 * Conservative levels for a model family no live sibling describes yet.
 * @param id - model id.
 * @returns level ids, or undefined when the family is unknown.
 */
function familyLevels(id) {
  if (/^claude/i.test(id)) return ['low', 'medium', 'high']
  if (/^gpt-6/i.test(id)) return ['low', 'medium', 'high', 'xhigh', 'max']
  if (/^(gpt-5|o1|o3|o4)/i.test(id)) return ['minimal', 'low', 'medium', 'high']
  if (/^gemini/i.test(id)) return ['minimal', 'low', 'medium', 'high']
  if (/^deepseek/i.test(id)) return ['low', 'high', 'max']
  return undefined
}

/**
 * Normalize a level declaration into ordered entries.
 * @param levels - an array of level ids, or an object mapping level id to wire value.
 * @returns ordered `[level, wire]` pairs, or undefined when nothing usable is declared.
 */
function normalizeLevels(levels) {
  const declared = new Map()
  if (Array.isArray(levels)) {
    for (const raw of levels) {
      if (typeof raw !== 'string') continue
      const level = raw.trim()
      if (!LEVELS.includes(level)) continue
      declared.set(level, level === 'off' ? null : level)
    }
  } else if (levels !== null && typeof levels === 'object') {
    for (const [rawLevel, rawWire] of Object.entries(levels)) {
      const level = rawLevel.trim()
      if (!LEVELS.includes(level)) continue
      if (level === 'off') {
        if (rawWire === null) declared.set(level, null)
        continue
      }
      if (typeof rawWire !== 'string' || rawWire.length === 0) continue
      declared.set(level, rawWire)
    }
  }
  const ordered = LEVELS.filter(level => declared.has(level)).map(level => [level, declared.get(level)])
  return ordered.some(([level]) => level !== 'off') ? ordered : undefined
}

/**
 * Convert ordered level entries into the `reasoningEfforts` object.
 * @param entries - normalized level entries.
 * @param adaptive - whether the model dispatches adaptive Anthropic effort.
 * @returns the adapter-ready dict, or undefined when it offers no thinking level.
 */
function toEfforts(entries, adaptive) {
  const efforts = {}
  for (const level of LEVELS) {
    const entry = entries.find(([candidate]) => candidate === level)
    if (entry === undefined) continue
    // Adaptive Anthropic thinking sends an effort name, not a budget, and has
    // no honest Off or Minimal: Omitting the field keeps the gateway default,
    // and a literal `minimal` is a value those models reject.
    if (adaptive && (level === 'off' || level === 'minimal')) continue
    efforts[level] = level === 'off' ? null : entry[1]
  }
  return Object.keys(efforts).some(level => level !== 'off') ? efforts : undefined
}

/**
 * Read one model entry's manual declaration.
 * Accepted shapes: `["low","high"]`, `{"levels": [...], "compat": {...}}`,
 * or a direct `{"low":"low","high":"high"}` dictionary.
 * @param raw - the provider/model value from the levels file.
 * @returns normalized declaration, or undefined when malformed.
 */
function readDeclaration(raw) {
  if (Array.isArray(raw)) return { entries: normalizeLevels(raw) }
  if (raw !== null && typeof raw === 'object') {
    if (raw.levels !== undefined) {
      return {
        entries: normalizeLevels(raw.levels),
        compat: raw.compat === undefined ? undefined : raw.compat,
      }
    }
    const keys = Object.keys(raw)
    if (keys.length > 0 && keys.every(key => LEVELS.includes(key))) {
      return { entries: normalizeLevels(raw) }
    }
  }
  return undefined
}

/**
 * Read the manual levels file.
 * @param path - absolute file path.
 * @returns the provider -> model -> declaration table, or the read/parse error.
 */
function readLevelsFile(path) {
  let text
  try {
    // Windows editors may save UTF-8 with a BOM; JSON.parse rejects it.
    text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  } catch (error) {
    if (error?.code === 'ENOENT') return { table: {}, error: undefined }
    return { table: {}, error: `levels file: ${messageOf(error)}` }
  }
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TypeError('root must be an object')
    }
    const table = parsed.providers !== null && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers)
      ? parsed.providers
      : parsed
    return { table: table !== null && typeof table === 'object' ? table : {}, error: undefined }
  } catch (error) {
    return { table: {}, error: `levels file ${path}: ${messageOf(error)}` }
  }
}

/**
 * Whether two `reasoningEfforts` dicts declare the same levels and wire values.
 * @param a - one dict.
 * @param b - the other.
 * @returns whether both dicts are equivalent.
 */
function sameEfforts(a, b) {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  const left = Object.keys(a)
  const right = Object.keys(b)
  return left.length === right.length && left.every(level => level in b && a[level] === b[level])
}

/**
 * Whether every compat field a declaration names is already stored.
 * @param stored - the model's current compat object.
 * @param desired - compat fields the plan wants.
 * @returns whether no compat write is needed.
 */
function hasCompat(stored, desired) {
  if (desired === undefined) return true
  if (stored === null || typeof stored !== 'object') return false
  return Object.entries(desired).every(([key, value]) => stored[key] === value)
}

/**
 * Write the run status atomically; failures are logged but never thrown.
 * @param path - absolute status file path.
 * @param status - JSON-shaped status document.
 * @param logger - plugin logger.
 */
function writeStatus(path, status, logger) {
  try {
    const temporary = `${path}.tmp`
    writeFileSync(temporary, `${JSON.stringify(status, null, 2)}\n`, 'utf8')
    renameSync(temporary, path)
  } catch (error) {
    logger.warn('effort-auto: could not write status file: %s', messageOf(error))
  }
}

/**
 * Host plugin entry point.
 * @param ctx - owning Cordis context.
 * @param config - the profile patch row's `config` object.
 */
export function apply(ctx, config = {}) {
  const profile = ctx.get('profileContext')
  const home = typeof profile?.home === 'string' ? profile.home : process.env.DSH_HOME ?? process.cwd()
  const options = resolveOptions(config, home)
  /**
   * Profile writes run through the config editor, which serializes them with
   * HMR. A callback that started inside an HMR transaction — an install, a
   * profile reload, or a timer created from one — cannot open another one, so
   * leave the ambient transaction before reconciling.
   */
  const outsideHmr = (operation) => {
    const executing = ctx.get('hmr')?.executing
    return typeof executing?.exit === 'function' ? executing.exit(operation) : operation()
  }
  let timer
  let running = false
  let queued = false
  /** Last settings revision whose write failed per provider/model, to avoid retry storms. */
  const failedAtRevision = new Map()
  /** Most recent write failure, kept across runs so the status file explains a quiet skip. */
  let lastFailure
  /** Most recent successful batch, kept across runs because the next run usually has nothing left to fill. */
  let lastApplied
  let lastAppliedAt
  /** Cached public model-capability catalog. */
  let catalog = options.autoFetch ? readCatalogCache(options.cacheFile) : undefined
  let catalogRefreshing
  let catalogError
  const cacheTtlMs = options.cacheTtlHours * 3600_000

  /** Coalesce every trigger into one settled run. */
  const schedule = (delay = DEBOUNCE_MS) => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void reconcile()
    }, delay)
  }

  /**
   * Refresh the public catalog once; concurrent callers share the one fetch.
   * A successful refresh is cached and triggers one more reconciliation.
   * @returns the fresh (or previous) catalog.
   */
  const refreshCatalog = async () => {
    if (catalogRefreshing !== undefined) return catalogRefreshing
    catalogRefreshing = (async () => {
      try {
        const fresh = await fetchCatalog({ timeoutMs: options.fetchTimeoutMs })
        catalog = fresh
        catalogError = undefined
        try {
          writeCatalogCache(options.cacheFile, fresh)
        } catch (error) {
          ctx.logger.warn('effort-auto: could not write catalog cache: %s', messageOf(error))
        }
        schedule(200)
        return fresh
      } catch (error) {
        catalogError = messageOf(error)
        ctx.logger.warn('effort-auto: model catalog refresh failed: %s', catalogError)
        return catalog
      } finally {
        catalogRefreshing = undefined
      }
    })()
    return catalogRefreshing
  }

  /** Serialize runs; a trigger during a run causes exactly one follow-up. */
  const reconcile = async () => {
    if (running) {
      queued = true
      return
    }
    running = true
    try {
      await outsideHmr(() => run())
    } catch (error) {
      ctx.logger.warn('effort-auto: reconciliation failed: %s', messageOf(error))
    } finally {
      running = false
      if (queued) {
        queued = false
        schedule(200)
      }
    }
  }

  /** One complete detection, plan, and write pass. */
  const run = async () => {
    let descriptor
    try {
      descriptor = ctx.settings.describe().find(entry => String(entry.ns) === 'llm-pi-ai')
    } catch (error) {
      ctx.logger.warn('effort-auto: settings are not readable yet: %s', messageOf(error))
      return
    }
    const status = {
      generatedAt: new Date().toISOString(),
      settingsRevision: descriptor?.revision ?? null,
      levelsFile: options.levelsFile,
      options: {
        autoDetect: options.autoDetect,
        inferFamilies: options.inferFamilies,
        autoCompat: options.autoCompat,
        autoFetch: options.autoFetch,
        write: options.write,
      },
      catalog: {
        enabled: options.autoFetch,
        fetchedAt: catalog?.fetchedAt ?? null,
        sources: catalog?.sources ?? [],
        entries: catalog?.entries?.length ?? 0,
        error: catalogError ?? null,
      },
      summary: '',
      applied: [],
      advertised: [],
      inspected: [],
      errors: [],
      lastApplied,
      lastAppliedAt,
      lastFailure,
    }
    if (descriptor === undefined) {
      status.errors.push('the llm-pi-ai configuration entry is not available in this profile')
      status.summary = 'The llm-pi-ai configuration entry is not available; nothing was changed.'
      writeStatus(options.statusFile, status, ctx.logger)
      return
    }

    if (options.autoFetch) {
      const stale = catalog === undefined || (Date.now() - catalog.fetchedAt) > cacheTtlMs
      if (catalog === undefined) await refreshCatalog()
      else if (stale) void refreshCatalog()
      status.catalog.fetchedAt = catalog?.fetchedAt ?? null
      status.catalog.sources = catalog?.sources ?? []
      status.catalog.entries = catalog?.entries?.length ?? 0
      status.catalog.error = catalogError ?? null
    }

    const providers = providersOf(descriptor.value)
    const levelsFile = readLevelsFile(options.levelsFile)
    if (levelsFile.error !== undefined) {
      // A file the user is editing must never silently turn into inferred
      // levels: fixing the file later cannot undo fields that were already
      // written, because filled models leave the target set.
      status.errors.push(levelsFile.error)
      status.summary = `Nothing was changed: the levels file could not be read (${levelsFile.error}).`
      writeStatus(options.statusFile, status, ctx.logger)
      return
    }
    const manual = levelsFile.table
    /** Every configured model with its live adapter metadata. */
    const configuredModels = []
    /** Families whose levels the adapter already advertises, keyed by provider. */
    const donors = new Map()

    for (const [providerId, provider] of Object.entries(providers)) {
      if (provider === null || typeof provider !== 'object') continue
      if (!Array.isArray(provider.models)) continue
      for (const model of provider.models) {
        if (model === null || typeof model !== 'object' || typeof model.id !== 'string') continue
        let info
        try {
          info = await ctx.llm.resolveModelInfo(providerId, model.id)
        } catch (error) {
          status.errors.push(`${providerId}/${model.id}: ${messageOf(error)}`)
          continue
        }
        const levels = advertisedLevels(info)
        status.inspected.push({
          provider: providerId,
          model: model.id,
          ownEfforts: Object.hasOwn(model, 'reasoningEfforts'),
          advertised: levels.length,
        })
        if (levels.length > 0) {
          status.advertised.push({ provider: providerId, model: model.id, levels })
          donors.set(`${providerId}\u0000${model.id}`, { providerId, modelId: model.id, levels })
        }
        configuredModels.push({ providerId, provider, model, index: provider.models.indexOf(model), levels })
      }
    }

    /**
     * Models that need a declaration: no advertised levels and no explicit
     * field. An explicit manual entry is authoritative even when the model
     * already carries auto-filled levels; an explicit `reasoningEfforts: false`
     * always wins over the file.
     */
    const targets = configuredModels.filter((item) => {
      if (item.model.reasoningEfforts === false) return false
      if (manual?.[item.providerId]?.[item.model.id] !== undefined) return true
      return item.levels.length === 0 && !Object.hasOwn(item.model, 'reasoningEfforts')
    })
    status.modelCount = configuredModels.length
    status.targetCount = targets.length
    if (targets.length === 0) {
      status.summary = 'Nothing to fill: every configured model already advertises reasoning levels.'
      writeStatus(options.statusFile, status, ctx.logger)
      return
    }

    const plans = []
    for (const item of targets) {
      const modelId = item.model.id
      const explicitRaw = manual?.[item.providerId]?.[modelId]
      const fallbackRaw = manual?.[item.providerId]?.['*']
      const explicitDeclaration = explicitRaw === undefined ? undefined : readDeclaration(explicitRaw)
      const override = explicitRaw !== undefined
      if (explicitRaw !== undefined && (explicitDeclaration === undefined || explicitDeclaration.entries === undefined)) {
        status.errors.push(`invalid levels declaration for ${item.providerId}/${modelId}; the model was skipped`)
        status.inspected.push({ provider: item.providerId, model: modelId, planned: false, reason: 'invalid declaration' })
        continue
      }
      let declaration = explicitDeclaration
      let entries = declaration?.entries
      let source = 'manual'
      let official
      if (entries === undefined && options.autoFetch) {
        official = lookupCatalog(catalog, item.providerId, modelId)
        if (official?.nonReasoning === true) {
          status.inspected.push({ provider: item.providerId, model: modelId, planned: false, reason: 'catalog: non-reasoning' })
          continue
        }
        if (official !== undefined && official.levels.length > 0) {
          entries = normalizeLevels(official.levels)
          source = `catalog:${official.source}`
        }
      }
      // A sibling still supplies the protocol-level facts (adaptive thinking)
      // even when the manual file or catalog chooses the levels themselves.
      let donor
      if (entries === undefined && options.autoDetect) {
        let bestScore = 0
        for (const candidate of donors.values()) {
          if (candidate.providerId !== item.providerId) continue
          if (candidate.modelId === modelId) continue
          const stem = commonStem(modelId, candidate.modelId)
          if (stem === undefined) continue
          if (stem.length <= bestScore) continue
          donor = candidate
          bestScore = stem.length
        }
      }
      if (entries === undefined && donor !== undefined) {
        entries = normalizeLevels(donor.levels)
        source = `adapter:${donor.modelId}`
      }
      if (entries === undefined && fallbackRaw !== undefined) {
        const fallback = readDeclaration(fallbackRaw)
        if (fallback === undefined || fallback.entries === undefined) {
          status.errors.push(`invalid levels declaration for ${item.providerId}/*; the model was skipped`)
          status.inspected.push({ provider: item.providerId, model: modelId, planned: false, reason: 'invalid declaration' })
          continue
        }
        declaration = fallback
        entries = fallback.entries
        source = 'manual:*'
      }
      if (entries === undefined && options.inferFamilies) {
        const family = familyLevels(modelId)
        if (family !== undefined) {
          entries = normalizeLevels(family)
          source = 'family'
        }
      }
      if (entries === undefined) {
        status.inspected.push({ provider: item.providerId, model: modelId, planned: false, reason: 'no source' })
        continue
      }

      const protocol = protocolOf(item.providerId, item.provider)
      const donorAdaptive = donor !== undefined
        && (donor.levels.includes('xhigh') || donor.levels.includes('max'))
        && !donor.levels.includes('off')
      const officialAdaptive = official !== undefined
        && (official.levels.includes('xhigh') || official.levels.includes('max'))
        && !official.levels.includes('off')
      const wantsAdaptive = (declaration?.compat !== null && typeof declaration?.compat === 'object' && declaration.compat.forceAdaptiveThinking === true)
        || (options.autoCompat && protocol === 'anthropic-messages' && (donorAdaptive || officialAdaptive))
      const adaptive = protocol === 'anthropic-messages' && wantsAdaptive
      const efforts = toEfforts(entries, adaptive)
      if (efforts === undefined) {
        status.errors.push(`${item.providerId}/${modelId}: declaration offers no thinking level`)
        continue
      }

      let compat
      if (declaration?.compat === false) {
        compat = undefined
      } else if (declaration?.compat !== null && typeof declaration?.compat === 'object') {
        compat = declaration.compat
      } else if (adaptive && item.provider?.compat?.forceAdaptiveThinking !== true) {
        compat = { forceAdaptiveThinking: true }
      }

      const providerRevision = descriptor.revision
      const failureKey = `${item.providerId}\u0000${modelId}`
      if (failedAtRevision.get(failureKey) === providerRevision) continue
      status.inspected.push({ provider: item.providerId, model: modelId, planned: true, source, efforts, ...override ? { override: true } : {} })
      plans.push({ providerId: item.providerId, modelId, efforts, compat, source, override })
    }

    if (plans.length === 0) {
      status.summary = 'No model matched a level source; see inspected[].reason.'
      writeStatus(options.statusFile, status, ctx.logger)
      return
    }

    if (!options.write) {
      status.preview = plans
      status.summary = `Dry run: ${plans.length} model(s) would be filled.`
      writeStatus(options.statusFile, status, ctx.logger)
      return
    }

    try {
      const applied = await writePlans(plans, status)
      for (const plan of plans) failedAtRevision.delete(`${plan.providerId}\u0000${plan.modelId}`)
      if (applied.length > 0) {
        lastApplied = status.applied
        lastAppliedAt = new Date().toISOString()
        status.lastApplied = lastApplied
        status.lastAppliedAt = lastAppliedAt
        status.summary = `Filled ${applied.length} model(s).`
        ctx.logger.info('effort-auto: filled reasoning levels for %s', applied.map(plan => `${plan.providerId}/${plan.modelId}`).join(', '))
      } else {
        status.summary = 'No model needed a write.'
      }
    } catch (error) {
      for (const plan of plans) failedAtRevision.set(`${plan.providerId}\u0000${plan.modelId}`, descriptor.revision)
      lastFailure = { at: new Date().toISOString(), message: messageOf(error) }
      status.lastFailure = lastFailure
      status.errors.push(`write failed: ${messageOf(error)}`)
      status.summary = `Write failed: ${messageOf(error)}`
      ctx.logger.warn('effort-auto: could not write reasoning levels: %s', messageOf(error))
    }
    writeStatus(options.statusFile, status, ctx.logger)
  }

  /**
   * Apply plans with fresh indices and optimistic revision protection.
   * @param plans - provider/model declarations to write.
   * @param status - mutable run status collecting outcomes.
   * @returns plans actually written.
   */
  const writePlans = async (plans, status) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const descriptor = ctx.settings.describe().find(entry => String(entry.ns) === 'llm-pi-ai')
      if (descriptor === undefined) throw new Error('the llm-pi-ai configuration entry disappeared')
      const providers = providersOf(descriptor.value)
      const ops = []
      const applied = []
      for (const plan of plans) {
        const provider = providers[plan.providerId]
        const models = Array.isArray(provider?.models) ? provider.models : []
        const index = models.findIndex(model => model !== null && typeof model === 'object' && model.id === plan.modelId)
        if (index < 0) {
          status.errors.push(`${plan.providerId}/${plan.modelId}: no longer present in the models list`)
          continue
        }
        if (Object.hasOwn(models[index], 'reasoningEfforts')) {
          if (!plan.override) continue
          const stored = models[index].reasoningEfforts
          if (stored === false) continue
          if (sameEfforts(stored, plan.efforts) && hasCompat(models[index].compat, plan.compat)) continue
        }
        const path = ['providers', plan.providerId, 'models', String(index)]
        ops.push({ op: 'set', path: [...path, 'reasoningEfforts'], value: plan.efforts })
        if (plan.compat !== undefined) {
          for (const [key, value] of Object.entries(plan.compat)) {
            ops.push({ op: 'set', path: [...path, 'compat', key], value })
          }
        }
        applied.push(plan)
      }
      if (ops.length === 0) return []
      try {
        await ctx.settings.mutate('llm-pi-ai', ops, descriptor.revision)
        status.applied.push(...applied.map(plan => ({
          provider: plan.providerId,
          model: plan.modelId,
          source: plan.source,
          ...plan.override ? { override: true } : {},
          efforts: plan.efforts,
          ...plan.compat === undefined ? {} : { compat: plan.compat },
        })))
        return applied
      } catch (error) {
        if (error?.code === 'SETTINGS_CONFLICT' && attempt < 2) {
          await new Promise(resolve => setTimeout(resolve, 150))
          continue
        }
        throw error
      }
    }
    return []
  }

  ctx.on('llm/adapters-updated', () => schedule())
  ctx.on('settings/document-updated', (ns) => {
    if (String(ns) === 'llm-pi-ai') schedule()
  })
  ctx.on('app-boot/config-reload', () => schedule(300))

  watchFile(options.levelsFile, { interval: 2000 }, () => {
    // A corrected manual file must retry models whose write previously failed at
    // the same configuration revision.
    failedAtRevision.clear()
    schedule(300)
  })
  const startupTimers = STARTUP_DELAYS.map(delay => setTimeout(() => { void reconcile() }, delay))
  ctx.effect(() => () => {
    unwatchFile(options.levelsFile)
    if (timer !== undefined) clearTimeout(timer)
    for (const startupTimer of startupTimers) clearTimeout(startupTimer)
  })
}
