import {describe, it, expect} from 'vitest'
import {
  DEFAULT_SERVER_OPTIONS,
  ENV_VARIABLE_NAMES,
  MINIMUM_WORKER_HEAP_MB,
  deriveWorkerMaxHeapMb,
  resolveServerOptions,
  validateServerOptions
} from './options'

describe('resolveServerOptions', () => {
  it('falls back to the defaults when nothing is configured', () => {
    const {options, warnings} = resolveServerOptions({}, {})

    expect(options).toEqual(DEFAULT_SERVER_OPTIONS)
    expect(warnings).toEqual([])
  })

  it('bounds renders by default so that peak memory stays independent of incoming load', () => {
    const {options} = resolveServerOptions({}, {})

    expect(options.maxConcurrency).toBe(2)
  })

  it('lets a client take no longer to send its request than a 5 second caller waits', () => {
    const {options} = resolveServerOptions({}, {})

    expect(options.requestTimeout).toBeLessThanOrEqual(5000)
    expect(options.headersTimeout).toBeLessThanOrEqual(options.requestTimeout)
  })

  it('reads values from the environment', () => {
    const {options, warnings} = resolveServerOptions(
      {},
      {
        [ENV_VARIABLE_NAMES.maxConcurrency]: '4',
        [ENV_VARIABLE_NAMES.maxQueue]: '8',
        [ENV_VARIABLE_NAMES.queueWaitTimeout]: '1500',
        [ENV_VARIABLE_NAMES.hydrateTimeout]: '3000',
        [ENV_VARIABLE_NAMES.requestTimeout]: '7000',
        [ENV_VARIABLE_NAMES.headersTimeout]: '4000',
        [ENV_VARIABLE_NAMES.maxBodySize]: '1024'
      }
    )

    expect(options).toEqual({
      maxConcurrency: 4,
      maxQueue: 8,
      queueWaitTimeout: 1500,
      hydrateTimeout: 3000,
      requestTimeout: 7000,
      headersTimeout: 4000,
      maxBodySize: 1024,
      excludeComponents: [],
      workerMaxRenders: 500,
      workerMaxHeapMb: 512,
      removeUnusedStyles: true
    })
    expect(warnings).toEqual([])
  })

  it('renders every component on the server by default', () => {
    expect(resolveServerOptions({}, {}).options.excludeComponents).toEqual([])
  })

  it('reads excluded components as a comma separated list, ignoring spaces and empty entries', () => {
    const {options, warnings} = resolveServerOptions(
      {},
      {[ENV_VARIABLE_NAMES.excludeComponents]: ' my-button, ,my-wrapper ,,'}
    )

    expect(options.excludeComponents).toEqual(['my-button', 'my-wrapper'])
    expect(warnings).toEqual([])
  })

  it('excludes nothing for an empty environment variable', () => {
    const {options} = resolveServerOptions({}, {[ENV_VARIABLE_NAMES.excludeComponents]: ''})

    expect(options.excludeComponents).toEqual([])
  })

  it('lets explicitly excluded components win over the environment', () => {
    const {options} = resolveServerOptions(
      {excludeComponents: ['my-button']},
      {[ENV_VARIABLE_NAMES.excludeComponents]: 'my-wrapper'}
    )

    expect(options.excludeComponents).toEqual(['my-button'])
  })

  it('warns and excludes nothing for excluded components that are not a list of strings', () => {
    const {options, warnings} = resolveServerOptions({excludeComponents: 'my-button' as any}, {})

    expect(options.excludeComponents).toEqual([])
    expect(warnings).toEqual([expect.stringContaining('excludeComponents')])
  })

  it('copies explicitly excluded components', () => {
    const excludeComponents = ['my-button']
    const {options} = resolveServerOptions({excludeComponents}, {})

    excludeComponents.push('my-wrapper')

    expect(options.excludeComponents).toEqual(['my-button'])
  })

  it('lets explicit options win over the environment', () => {
    const {options} = resolveServerOptions({maxConcurrency: 2}, {[ENV_VARIABLE_NAMES.maxConcurrency]: '9'})

    expect(options.maxConcurrency).toBe(2)
  })

  it('ignores empty environment variables', () => {
    const {options, warnings} = resolveServerOptions({}, {[ENV_VARIABLE_NAMES.maxConcurrency]: '   '})

    expect(options.maxConcurrency).toBe(DEFAULT_SERVER_OPTIONS.maxConcurrency)
    expect(warnings).toEqual([])
  })

  it('warns and keeps the default for an unparsable environment variable', () => {
    const {options, warnings} = resolveServerOptions({}, {[ENV_VARIABLE_NAMES.maxQueue]: 'lots'})

    expect(options.maxQueue).toBe(DEFAULT_SERVER_OPTIONS.maxQueue)
    expect(warnings).toEqual([expect.stringContaining(ENV_VARIABLE_NAMES.maxQueue)])
  })

  it('warns and keeps the default for a value below the allowed minimum', () => {
    const {options, warnings} = resolveServerOptions({maxConcurrency: 0}, {})

    expect(options.maxConcurrency).toBe(DEFAULT_SERVER_OPTIONS.maxConcurrency)
    expect(warnings).toEqual([expect.stringContaining('maxConcurrency')])
  })

  it('warns and keeps the default for a non integer value', () => {
    const {options, warnings} = resolveServerOptions({}, {[ENV_VARIABLE_NAMES.hydrateTimeout]: '1500.5'})

    expect(options.hydrateTimeout).toBe(DEFAULT_SERVER_OPTIONS.hydrateTimeout)
    expect(warnings).toEqual([expect.stringContaining(ENV_VARIABLE_NAMES.hydrateTimeout)])
  })

  it('accepts a zero length queue, which turns every wait into an immediate rejection', () => {
    const {options, warnings} = resolveServerOptions({maxQueue: 0}, {})

    expect(options.maxQueue).toBe(0)
    expect(warnings).toEqual([])
  })
})

describe('validateServerOptions', () => {
  it('holds for the shipped defaults', () => {
    expect(validateServerOptions({...DEFAULT_SERVER_OPTIONS})).toEqual([])
  })

  it('accepts a headers timeout equal to the request timeout', () => {
    expect(validateServerOptions({...DEFAULT_SERVER_OPTIONS, headersTimeout: 7000, requestTimeout: 7000})).toEqual([])
  })

  it('warns and clamps a headers timeout that exceeds the request timeout', () => {
    const options = {...DEFAULT_SERVER_OPTIONS, headersTimeout: 8000, requestTimeout: 6000}
    const warnings = validateServerOptions(options)

    expect(warnings).toEqual([expect.stringContaining(ENV_VARIABLE_NAMES.headersTimeout)])
    expect(options.headersTimeout).toBe(6000)
  })

  it('skips the check when the request timeout is disabled', () => {
    const options = {...DEFAULT_SERVER_OPTIONS, headersTimeout: 8000, requestTimeout: 0}

    expect(validateServerOptions(options)).toEqual([])
    expect(options.headersTimeout).toBe(8000)
  })
})

describe('DEFAULT_SERVER_OPTIONS', () => {
  it('fits queue wait plus render budget into a 5 second caller timeout with headroom', () => {
    expect(DEFAULT_SERVER_OPTIONS.queueWaitTimeout + DEFAULT_SERVER_OPTIONS.hydrateTimeout).toBeLessThan(5000)
  })
})

describe('worker heap limit', () => {
  const MB = 1024 * 1024

  it('keeps the fixed default without a memory limit', () => {
    expect(resolveServerOptions({}, {}).options.workerMaxHeapMb).toBe(DEFAULT_SERVER_OPTIONS.workerMaxHeapMb)
  })

  it('splits the memory limit between the workers, after the main thread reserve', () => {
    const {options} = resolveServerOptions({maxConcurrency: 2}, {}, 1024 * MB)

    expect(options.workerMaxHeapMb).toBe(deriveWorkerMaxHeapMb(1024 * MB, 2))
    expect(options.workerMaxHeapMb).toBeGreaterThan(MINIMUM_WORKER_HEAP_MB)
    expect(options.workerMaxHeapMb * 2).toBeLessThan(1024)
  })

  it('gives each worker less when there are more of them', () => {
    expect(deriveWorkerMaxHeapMb(1024 * MB, 4)).toBeLessThan(deriveWorkerMaxHeapMb(1024 * MB, 2))
  })

  it.each([
    ['an option', {workerMaxHeapMb: 300}, {}],
    ['the environment', {}, {[ENV_VARIABLE_NAMES.workerMaxHeapMb]: '300'}]
  ])('lets %s override the derived limit', (_case, options, env) => {
    expect(resolveServerOptions(options, env, 1024 * MB).options.workerMaxHeapMb).toBe(300)
  })

  it.each([
    ['an unusable option', {workerMaxHeapMb: 'abc' as any}, {}],
    ['an unusable environment variable', {}, {[ENV_VARIABLE_NAMES.workerMaxHeapMb]: 'abc'}],
    ['an environment variable below the minimum', {}, {[ENV_VARIABLE_NAMES.workerMaxHeapMb]: '1'}]
  ])('keeps the derived limit for %s', (_case, options, env) => {
    const {options: resolved, warnings} = resolveServerOptions(options, env, 1024 * MB)

    expect(resolved.workerMaxHeapMb).toBe(deriveWorkerMaxHeapMb(1024 * MB, 2))
    expect(warnings).toHaveLength(1)
  })

  it('warns when the concurrency does not fit into the memory limit', () => {
    const {options, warnings} = resolveServerOptions({maxConcurrency: 4}, {}, 500 * MB)

    expect(options.workerMaxHeapMb).toBeLessThan(MINIMUM_WORKER_HEAP_MB)
    expect(warnings).toEqual([expect.stringContaining(ENV_VARIABLE_NAMES.maxConcurrency)])
  })

  it('reads the number of renders after which a worker is replaced, 0 included', () => {
    expect(resolveServerOptions({}, {}).options.workerMaxRenders).toBe(500)
    expect(resolveServerOptions({}, {[ENV_VARIABLE_NAMES.workerMaxRenders]: '0'}).options.workerMaxRenders).toBe(0)
  })
})

describe('removeUnusedStyles', () => {
  it('keeps Stencil removing unused styles by default', () => {
    expect(resolveServerOptions({}, {}).options.removeUnusedStyles).toBe(true)
  })

  it.each([
    ['false', false],
    ['0', false],
    ['TRUE', true],
    ['1', true]
  ])('reads %s from the environment', (value, expected) => {
    const {options, warnings} = resolveServerOptions({}, {[ENV_VARIABLE_NAMES.removeUnusedStyles]: value})

    expect(options.removeUnusedStyles).toBe(expected)
    expect(warnings).toEqual([])
  })

  it('warns about and ignores anything else', () => {
    const {options, warnings} = resolveServerOptions({}, {[ENV_VARIABLE_NAMES.removeUnusedStyles]: 'nope'})

    expect(options.removeUnusedStyles).toBe(true)
    expect(warnings).toEqual([expect.stringContaining(ENV_VARIABLE_NAMES.removeUnusedStyles)])
  })

  it('lets an option win over the environment', () => {
    expect(
      resolveServerOptions({removeUnusedStyles: false}, {[ENV_VARIABLE_NAMES.removeUnusedStyles]: 'true'}).options
        .removeUnusedStyles
    ).toBe(false)
  })
})
