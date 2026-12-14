import {Worker} from 'worker_threads'
import type {RenderConfig, RenderJob, RenderOutcome} from './render'
import type {RenderRequestMessage, WorkerData, WorkerMessage} from './worker'

export const WORKER_STATES = ['starting', 'idle', 'busy'] as const
export type WorkerState = (typeof WORKER_STATES)[number]

export const RESTART_REASONS = ['timeout', 'max_renders', 'crash', 'startup_failure'] as const
export type RestartReason = (typeof RESTART_REASONS)[number]

/** A worker that fails to start this many times in a row is given up on. */
export const MAX_STARTUP_FAILURES = 3

/** A worker that has not loaded the hydrate app after this many milliseconds failed to start. */
export const STARTUP_TIMEOUT_MS = 30_000

/**
 * A render that did not produce an outcome: the worker died (`crash`), was stopped because it ran
 * past the hard timeout (`timeout`), or there was no worker to run it (`unavailable`).
 */
export class WorkerRenderError extends Error {
  constructor(
    readonly reason: 'crash' | 'timeout' | 'unavailable',
    message: string
  ) {
    super(message)
    this.name = 'WorkerRenderError'
  }
}

export interface WorkerPoolOptions {
  workerScript: string
  size: number
  /** Renders after which a worker is replaced, 0 to never replace it for that reason. */
  maxRenders: number
  /** Old generation heap limit per worker in MB. */
  maxHeapMb: number
  /** Milliseconds after which a render is stopped by terminating its worker. */
  hardTimeout: number
  /** Milliseconds a worker may take to load the hydrate app, `STARTUP_TIMEOUT_MS` by default. */
  startupTimeout?: number
  config: RenderConfig
  onRestart?: (reason: RestartReason, error?: string) => void
  /**
   * Called once a worker failed to start `MAX_STARTUP_FAILURES` times in a row. The pool cannot
   * render at full capacity anymore and does not try again: the process is meant to exit, so that
   * the container is restarted.
   */
  onGiveUp: (error: Error) => void
}

interface Job {
  id: number
  resolve: (outcome: RenderOutcome) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface Slot {
  state: WorkerState
  worker?: Worker
  renders: number
  startupFailures: number
  /** Set while a worker is terminated on purpose, so its exit is not taken for a crash. */
  recycling: boolean
  job?: Job
  /** Called once the slot can take the next render again. */
  onIdle?: () => void
}

export interface WorkerPool {
  /** Resolves once every worker has loaded the hydrate app, never if one is given up on. */
  ready: Promise<void>
  /**
   * Runs a render on an idle worker. `onIdle` is called once that worker, or its replacement, can
   * take the next render, which is later than the render settles when the worker is replaced. It
   * is never called once that worker is given up on.
   */
  run: (job: RenderJob, onIdle: () => void) => Promise<RenderOutcome>
  states: () => Record<WorkerState, number>
  close: () => Promise<void>
}

/**
 * A fixed number of render workers. Each one renders one request at a time, so the hydrate app's
 * CPU bound work runs off the main thread, which stays free to answer `/healthz` and `/metrics`.
 */
export const createWorkerPool = (options: WorkerPoolOptions): WorkerPool => {
  const {workerScript, size, maxRenders, maxHeapMb, hardTimeout, config, onRestart, onGiveUp} = options
  const startupTimeout = options.startupTimeout ?? STARTUP_TIMEOUT_MS
  const slots: Slot[] = Array.from({length: size}, () => ({
    state: 'starting',
    renders: 0,
    startupFailures: 0,
    recycling: false
  }))
  let closed = false
  let nextId = 1
  let resolveReady: () => void = () => undefined
  const ready = new Promise<void>(resolve => (resolveReady = resolve))

  const checkReady = () => {
    if (slots.every(slot => slot.state === 'idle')) {
      resolveReady()
    }
  }

  const becomeIdle = (slot: Slot) => {
    slot.state = 'idle'
    const onIdle = slot.onIdle
    slot.onIdle = undefined
    onIdle?.()
  }

  const spawn = (slot: Slot) => {
    if (closed) {
      return
    }

    slot.state = 'starting'
    slot.renders = 0

    const worker = new Worker(workerScript, {
      workerData: {config} satisfies WorkerData,
      resourceLimits: {maxOldGenerationSizeMb: maxHeapMb}
    })
    slot.worker = worker
    let dead = false
    // a worker that hangs while loading would otherwise keep its slot starting forever
    const startupTimer = setTimeout(() => void worker.terminate(), startupTimeout)

    worker.on('message', (message: WorkerMessage) => {
      if (message.type === 'ready') {
        clearTimeout(startupTimer)
        slot.startupFailures = 0
        becomeIdle(slot)
        checkReady()
        return
      }

      if (slot.job?.id === message.id) {
        finish(slot, message)
      }
    })

    // 'error' is followed by 'exit', and a death must only be handled once
    const onDeath = (error?: Error) => {
      if (dead) {
        return
      }
      dead = true
      clearTimeout(startupTimer)
      slot.worker = undefined
      handleDeath(slot, error)
    }

    worker.on('error', onDeath)
    worker.on('exit', () => onDeath())
  }

  const handleDeath = (slot: Slot, error?: Error) => {
    const job = slot.job
    slot.job = undefined

    if (job) {
      clearTimeout(job.timer)
      job.reject(new WorkerRenderError(closed ? 'unavailable' : 'crash', error?.message ?? 'worker exited'))
    }

    if (closed) {
      return
    }

    if (slot.recycling) {
      slot.recycling = false
      spawn(slot)
      return
    }

    if (slot.state === 'starting') {
      slot.startupFailures++
      onRestart?.('startup_failure', error?.message)

      if (slot.startupFailures >= MAX_STARTUP_FAILURES) {
        onGiveUp(
          new Error(
            `render worker failed to start ${MAX_STARTUP_FAILURES} times in a row: ${error?.message ?? 'worker exited'}`
          )
        )
        return
      }
    } else {
      onRestart?.('crash', error?.message)
    }

    spawn(slot)
  }

  // Terminate first and start the replacement once the old one is gone: having both at the same
  // time would hold one more copy of the hydrate app in memory than the limits were planned for.
  const recycle = (slot: Slot, reason: RestartReason) => {
    onRestart?.(reason)
    slot.recycling = true
    slot.state = 'starting'
    void slot.worker?.terminate()
  }

  const finish = (slot: Slot, message: Exclude<WorkerMessage, {type: 'ready'}>) => {
    const job = slot.job

    if (!job) {
      return
    }

    clearTimeout(job.timer)
    slot.job = undefined
    slot.renders++

    if (message.type === 'failed') {
      job.reject(new Error(message.error))
    } else {
      job.resolve(message.outcome)
    }

    if (message.type === 'done' && message.outcome.result === 'timeout') {
      recycle(slot, 'timeout')
    } else if (maxRenders > 0 && slot.renders >= maxRenders) {
      recycle(slot, 'max_renders')
    } else {
      becomeIdle(slot)
    }
  }

  const run = (job: RenderJob, onIdle: () => void): Promise<RenderOutcome> => {
    const slot = slots.find(candidate => candidate.state === 'idle')

    if (closed || !slot?.worker) {
      onIdle()
      return Promise.reject(new WorkerRenderError('unavailable', 'no render worker available'))
    }

    const worker = slot.worker
    const id = nextId++
    slot.state = 'busy'
    slot.onIdle = onIdle

    return new Promise<RenderOutcome>((resolve, reject) => {
      // Stencil's own timeout is a timer inside the worker, which a synchronous render never lets
      // fire. Terminating the worker is the only way to stop such a render.
      const timer = setTimeout(() => {
        if (slot.job?.id !== id) {
          return
        }
        slot.job = undefined
        reject(new WorkerRenderError('timeout', `render exceeded ${hardTimeout}ms`))
        recycle(slot, 'timeout')
      }, hardTimeout)

      slot.job = {id, resolve, reject, timer}
      worker.postMessage({id, job} satisfies RenderRequestMessage)
    })
  }

  slots.forEach(spawn)

  return {
    ready,
    run,
    states: () => {
      const counts = Object.fromEntries(WORKER_STATES.map(state => [state, 0])) as Record<WorkerState, number>
      for (const slot of slots) {
        counts[slot.state]++
      }
      return counts
    },
    close: async () => {
      closed = true
      resolveReady()
      await Promise.all(slots.map(slot => slot.worker?.terminate()))
    }
  }
}
