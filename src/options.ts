import {totalmem} from 'os'

/**
 * Configuration for the hydrate server.
 *
 * Every option can be set programmatically, via an environment variable or left at its default,
 * in that order of precedence. The generated `index.js` of the output target calls `createServer`
 * without options, so in a container deployment the environment variables are the way in.
 */
export interface ServerOptions {
  /**
   * Number of render workers. Each worker renders one request at a time, so this is also the
   * maximum number of renders running at the same time.
   */
  maxConcurrency?: number
  /** Maximum number of requests allowed to wait for a render slot. */
  maxQueue?: number
  /** Milliseconds a request may wait for a render slot before it is answered with 503. */
  queueWaitTimeout?: number
  /** Milliseconds a single render may take, passed to Stencil as `timeout`. */
  hydrateTimeout?: number
  /**
   * Milliseconds for `server.requestTimeout`: how long a client may take to send the complete
   * request. Protects against slow or stalled uploads. It does not limit how long a render takes.
   */
  requestTimeout?: number
  /** Milliseconds for `server.headersTimeout`: how long a client may take to send the headers. */
  headersTimeout?: number
  /** Maximum accepted request body size in bytes. Larger bodies are answered with 413. */
  maxBodySize?: number
  /**
   * Tag names of components that Stencil leaves unrendered on the server, passed to Stencil as
   * `excludeComponents`. They stay plain elements in the response and are rendered by the client.
   * The environment variable takes a comma separated list.
   */
  excludeComponents?: string[]
  /** Renders after which a worker is replaced by a fresh one, 0 to never replace it for that reason. */
  workerMaxRenders?: number
  /**
   * Old generation heap limit per worker in MB. A worker that exceeds it dies on its own and is
   * replaced, instead of taking the whole process down. Derived from the container's memory limit
   * when not set, see `deriveWorkerMaxHeapMb`.
   */
  workerMaxHeapMb?: number
  /**
   * Whether Stencil strips CSS rules that match nothing in the rendered page. Turning it off saves
   * CPU per render at the cost of larger responses. The environment variable takes `false` or `0`.
   */
  removeUnusedStyles?: boolean
}

export type ResolvedServerOptions = Required<ServerOptions>

export const DEFAULT_SERVER_OPTIONS: ResolvedServerOptions = {
  maxConcurrency: 2,
  maxQueue: 32,
  queueWaitTimeout: 1000,
  hydrateTimeout: 3500,
  requestTimeout: 5000,
  headersTimeout: 5000,
  maxBodySize: 2 * 1024 * 1024,
  excludeComponents: [],
  workerMaxRenders: 500,
  workerMaxHeapMb: 512,
  removeUnusedStyles: true
}

/** Memory kept back for the main thread and each worker's memory outside its old generation heap. */
export const MAIN_THREAD_RESERVE_MB = 64
/** Share of a worker's part of the memory limit given to its old generation heap. */
export const WORKER_HEAP_SHARE = 0.75
/** Below this heap limit per worker the configured concurrency most likely does not fit. */
export const MINIMUM_WORKER_HEAP_MB = 192

export const ENV_VARIABLE_NAMES: Record<keyof ServerOptions, string> = {
  maxConcurrency: 'HYDRATE_CONCURRENCY',
  maxQueue: 'HYDRATE_MAX_QUEUE',
  queueWaitTimeout: 'HYDRATE_QUEUE_WAIT_TIMEOUT',
  hydrateTimeout: 'HYDRATE_TIMEOUT',
  requestTimeout: 'HYDRATE_REQUEST_TIMEOUT',
  headersTimeout: 'HYDRATE_HEADERS_TIMEOUT',
  maxBodySize: 'HYDRATE_MAX_BODY_SIZE',
  excludeComponents: 'HYDRATE_EXCLUDE_COMPONENTS',
  workerMaxRenders: 'HYDRATE_WORKER_MAX_RENDERS',
  workerMaxHeapMb: 'HYDRATE_WORKER_MAX_HEAP_MB',
  removeUnusedStyles: 'HYDRATE_REMOVE_UNUSED_STYLES'
}

type IntegerOption = Exclude<keyof ServerOptions, 'excludeComponents' | 'removeUnusedStyles'>

const MINIMUM_VALUES: Record<IntegerOption, number> = {
  maxConcurrency: 1,
  maxQueue: 0,
  queueWaitTimeout: 0,
  hydrateTimeout: 1,
  requestTimeout: 0,
  headersTimeout: 0,
  maxBodySize: 1,
  workerMaxRenders: 0,
  workerMaxHeapMb: 16
}

const OPTION_NAMES = Object.keys(MINIMUM_VALUES) as IntegerOption[]

export interface OptionResolution {
  options: ResolvedServerOptions
  warnings: string[]
}

const isUsable = (value: unknown, minimum: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= minimum

/**
 * Resolves the effective configuration and collects human readable warnings.
 *
 * Warnings are returned rather than logged so that this module stays free of side effects and
 * the caller can route them through its own logging.
 */
export const resolveServerOptions = (
  options: ServerOptions = {},
  env: Record<string, string | undefined> = process.env,
  /** The container's memory limit in bytes, see `detectMemoryLimit`. */
  memoryLimit?: number
): OptionResolution => {
  const warnings: string[] = []
  const resolved = {...DEFAULT_SERVER_OPTIONS}
  // only a usable value replaces the limit derived from the memory limit
  const heapLimitGiven =
    isUsable(options.workerMaxHeapMb, MINIMUM_VALUES.workerMaxHeapMb) ||
    (options.workerMaxHeapMb === undefined &&
      isUsable(Number(env[ENV_VARIABLE_NAMES.workerMaxHeapMb] || NaN), MINIMUM_VALUES.workerMaxHeapMb))

  for (const name of OPTION_NAMES) {
    const minimum = MINIMUM_VALUES[name]
    const envName = ENV_VARIABLE_NAMES[name]
    const given = options[name]

    if (given !== undefined) {
      if (isUsable(given, minimum)) {
        resolved[name] = given
        continue
      }
      warnings.push(
        `option "${name}" must be an integer >= ${minimum}, got ${JSON.stringify(given)}; using ${resolved[name]}`
      )
      continue
    }

    const fromEnv = env[envName]

    if (fromEnv === undefined || fromEnv.trim() === '') {
      continue
    }

    const parsed = Number(fromEnv)

    if (isUsable(parsed, minimum)) {
      resolved[name] = parsed
      continue
    }

    warnings.push(
      `${envName} must be an integer >= ${minimum}, got ${JSON.stringify(fromEnv)}; using ${resolved[name]}`
    )
  }

  const excludeComponents = options.excludeComponents
  const excludeComponentsFromEnv = env[ENV_VARIABLE_NAMES.excludeComponents]

  if (excludeComponents !== undefined) {
    if (Array.isArray(excludeComponents) && excludeComponents.every(tag => typeof tag === 'string')) {
      // a copy, since Stencil reads the list on every render and the caller may change theirs
      resolved.excludeComponents = [...excludeComponents]
    } else {
      warnings.push(
        `option "excludeComponents" must be an array of strings, got ${JSON.stringify(excludeComponents)}; using []`
      )
    }
  } else if (excludeComponentsFromEnv !== undefined) {
    resolved.excludeComponents = excludeComponentsFromEnv
      .split(',')
      .map(tag => tag.trim())
      .filter(tag => tag !== '')
  }

  const removeUnusedStyles = options.removeUnusedStyles
  const removeUnusedStylesFromEnv = (env[ENV_VARIABLE_NAMES.removeUnusedStyles] ?? '').trim().toLowerCase()

  if (removeUnusedStyles !== undefined) {
    if (typeof removeUnusedStyles === 'boolean') {
      resolved.removeUnusedStyles = removeUnusedStyles
    } else {
      warnings.push(
        `option "removeUnusedStyles" must be a boolean, got ${JSON.stringify(removeUnusedStyles)}; using true`
      )
    }
  } else if (removeUnusedStylesFromEnv !== '') {
    if (['false', '0', 'true', '1'].includes(removeUnusedStylesFromEnv)) {
      resolved.removeUnusedStyles = removeUnusedStylesFromEnv === 'true' || removeUnusedStylesFromEnv === '1'
    } else {
      warnings.push(
        `${ENV_VARIABLE_NAMES.removeUnusedStyles} must be true, false, 1 or 0, got ${JSON.stringify(removeUnusedStylesFromEnv)}; using true`
      )
    }
  }

  if (!heapLimitGiven && memoryLimit !== undefined) {
    resolved.workerMaxHeapMb = deriveWorkerMaxHeapMb(memoryLimit, resolved.maxConcurrency)
  }

  if (resolved.workerMaxHeapMb < MINIMUM_WORKER_HEAP_MB) {
    warnings.push(
      `the heap limit per worker is only ${resolved.workerMaxHeapMb}MB` +
        (memoryLimit !== undefined ? ` with a memory limit of ${Math.floor(memoryLimit / MB)}MB` : '') +
        `; lower ${ENV_VARIABLE_NAMES.maxConcurrency} or raise the memory limit`
    )
  }

  warnings.push(...validateServerOptions(resolved))

  return {options: resolved, warnings}
}

const MB = 1024 * 1024

/**
 * The memory limit of the container (cgroup), or `undefined` without one. Depending on platform
 * and Node version "no limit" comes back as 0, as `undefined` or as a huge number, so anything not
 * below the machine's memory counts as no limit.
 */
export const detectMemoryLimit = (): number | undefined => {
  const limit = process.constrainedMemory?.()
  return typeof limit === 'number' && limit > 0 && limit < totalmem() ? limit : undefined
}

/**
 * Splits the memory limit between the workers. `maxOldGenerationSizeMb` only caps the old
 * generation heap, while a worker also needs young generation, code space and buffers, so each
 * worker's heap gets only a share of its part.
 */
export const deriveWorkerMaxHeapMb = (memoryLimit: number, workers: number) =>
  Math.max(
    MINIMUM_VALUES.workerMaxHeapMb,
    Math.floor(((memoryLimit / MB - MAIN_THREAD_RESERVE_MB) / workers) * WORKER_HEAP_SHARE)
  )

/**
 * Checks that the options are consistent with each other and corrects them where they are not.
 *
 * Node only enforces `headersTimeout <= requestTimeout` when both are passed to the `http.Server`
 * constructor, not when they are assigned afterwards as done here. A larger `headersTimeout` would
 * silently have no effect, so it is clamped to `requestTimeout` instead.
 */
export const validateServerOptions = (options: ResolvedServerOptions): string[] => {
  const warnings: string[] = []

  if (options.requestTimeout > 0 && options.headersTimeout > options.requestTimeout) {
    warnings.push(
      `headersTimeout (${options.headersTimeout}ms) must not exceed requestTimeout (${options.requestTimeout}ms); ` +
        `using ${options.requestTimeout}ms. Lower ${ENV_VARIABLE_NAMES.headersTimeout} ` +
        `or raise ${ENV_VARIABLE_NAMES.requestTimeout}.`
    )
    options.headersTimeout = options.requestTimeout
  }

  return warnings
}
