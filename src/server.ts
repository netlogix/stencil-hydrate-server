import * as http from 'http'
import {detectMemoryLimit, resolveServerOptions, type ServerOptions} from './options'
import {createSemaphore, QueueRejectedError, type RenderSlot} from './semaphore'
import {createMetrics, METRICS_CONTENT_TYPE, type RenderResult} from './metrics'
import {createWorkerPool, WorkerRenderError} from './worker-pool'
import type {RenderOutcome} from './render'

export type {ServerOptions} from './options'
export {runWorker} from './worker'

export interface CreateServerOptions extends ServerOptions {
  /** Script every render worker runs: it loads the hydrate app and calls `runWorker`. */
  workerScript: string
  /** Milliseconds a worker may take to load the hydrate app, 30 s by default. */
  workerStartupTimeout?: number
}

/**
 * Grace on top of the hydrate timeout before a render that never yields is stopped by terminating
 * its worker. Stencil's timeout only covers hydration: serializing the document and cutting out
 * the fragment come after it, and take up to about a second for a 2 MB document with 1 CPU.
 */
export const HARD_TIMEOUT_GRACE_MS = 1000

/**
 * Based on https://github.com/csquared/node-logfmt/blob/master/lib/stringify.js with additions for nested objects
 * from https://github.com/buptliuhs/node-logfmt/blob/support-nested-object/lib/stringify.js adjusted to be able
 * to handle multidimensional nested objects/arrays and newline encoding.
 */
const logfmt = function (data: any, prefix: string = ''): string {
  const line = []

  for (const key in data) {
    const outputKey = prefix ? `${prefix}.${key}` : key

    let value = data[key]

    if (typeof value === 'object' || Array.isArray(value)) {
      line.push(logfmt(value, outputKey))
      continue
    }

    const isNull = value === null || value === undefined

    value = isNull ? '' : String(value)

    const needsEscaping = value.includes('"') || value.includes('\\') || value.includes('\n')
    const needsQuoting = needsEscaping || value.includes(' ') || value.includes('=')

    if (needsEscaping) {
      value = value.replace(/["\\]/g, '\\$&')
      value = value.replace(/\n/g, '\\n')
    }

    if (needsQuoting) {
      value = '"' + value + '"'
    }

    if (value === '' && !isNull) {
      value = '""'
    }

    line.push(outputKey + '=' + value)
  }

  return line.join(' ')
}

/**
 * Reads the request body, giving up as soon as it exceeds `maxBodySize`.
 *
 * `Content-Length` is checked up front where present, and the received bytes are counted while
 * streaming because chunked requests do not announce their size. Returns `null` when the limit
 * is exceeded.
 */
const readBody = async (request: http.IncomingMessage, maxBodySize: number): Promise<Buffer | null> => {
  const announcedLength = Number(request.headers['content-length'])

  if (Number.isFinite(announcedLength) && announcedLength > maxBodySize) {
    return null
  }

  const chunks: Buffer[] = []
  let size = 0

  for await (const chunk of request) {
    size += chunk.length

    if (size > maxBodySize) {
      return null
    }

    chunks.push(chunk)
  }

  return Buffer.concat(chunks)
}

interface RenderRequest {
  body: string
  url?: string
  labels?: unknown
  settings?: unknown
}

/**
 * Parses the request payload. Returns `null` for anything that is not a JSON object with a string
 * `body`, so that malformed requests are answered with 400 instead of surfacing as a server error.
 */
const parsePayload = (rawBody: Buffer): RenderRequest | null => {
  let payload: unknown

  try {
    payload = JSON.parse(rawBody.toString())
  } catch {
    return null
  }

  if (typeof payload !== 'object' || payload === null || typeof (payload as RenderRequest).body !== 'string') {
    return null
  }

  return payload as RenderRequest
}

/**
 * Starts the render workers and resolves with the HTTP server once they have loaded the hydrate
 * app, so that the server only starts listening when it can render.
 *
 * Rejects when a worker cannot be started, and emits `error` on the server when that happens
 * later: the process should exit then, so that the container gets restarted.
 */
export const createServer = async ({
  workerScript,
  workerStartupTimeout,
  ...serverOptions
}: CreateServerOptions): Promise<http.Server> => {
  const {options, warnings} = resolveServerOptions(serverOptions, process.env, detectMemoryLimit())

  for (const warning of warnings) {
    console.log(logfmt({time: new Date().toJSON(), level: 'warn', message: warning}))
  }

  const semaphore = createSemaphore(options)
  let started = false
  let failStartup: (error: Error) => void = () => undefined
  const startupFailed = new Promise<never>((_, reject) => (failStartup = reject))
  const pool = createWorkerPool({
    workerScript,
    size: options.maxConcurrency,
    maxRenders: options.workerMaxRenders,
    maxHeapMb: options.workerMaxHeapMb,
    hardTimeout: options.hydrateTimeout + HARD_TIMEOUT_GRACE_MS,
    startupTimeout: workerStartupTimeout,
    config: {
      hydrateTimeout: options.hydrateTimeout,
      excludeComponents: options.excludeComponents,
      removeUnusedStyles: options.removeUnusedStyles
    },
    onRestart: (reason, error) => {
      metrics.countWorkerRestart(reason)
      console.log(
        logfmt({
          time: new Date().toJSON(),
          level: reason === 'crash' || reason === 'startup_failure' ? 'error' : 'info',
          message: 'Replacing render worker',
          reason: reason,
          error: error
        })
      )
    },
    onGiveUp: error => {
      console.log(logfmt({time: new Date().toJSON(), level: 'error', message: 'Giving up', error: error.message}))
      if (started) {
        server.emit('error', error)
      } else {
        failStartup(error)
      }
    }
  })
  // Bodies are buffered before a request reaches the queue, so the queue alone does not bound
  // their memory. Admitting at most as many requests as there are slots plus queue entries does.
  const maxAdmitted = options.maxConcurrency + options.maxQueue
  let admitted = 0
  const metrics = createMetrics({
    activeRenders: () => semaphore.active,
    queueDepth: () => semaphore.queued,
    workerStates: () => pool.states()
  })

  const server = http.createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/healthz') {
      // Busy or restarting workers are no reason to fail a liveness probe. A worker that cannot be
      // started anymore ends the process instead, see onGiveUp.
      response.statusCode = 200
      response.write('ok')
      response.end()
      return
    }

    if (request.method === 'GET' && request.url === '/metrics') {
      response.writeHead(200, {'Content-Type': METRICS_CONTENT_TYPE})
      response.write(metrics.render())
      response.end()
      return
    }

    if (request.method !== 'POST') {
      console.log(
        logfmt({
          time: new Date().toJSON(),
          status: 405,
          method: request.method,
          url: request.url
        })
      )
      response.statusCode = 405
      response.end()
      return
    }

    if (admitted >= maxAdmitted) {
      metrics.countRejected('too_many_requests')
      console.log(
        logfmt({
          time: new Date().toJSON(),
          status: 503,
          statusMessage: 'Hydrate server busy',
          reason: 'too_many_requests',
          admitted: admitted,
          active: semaphore.active,
          queued: semaphore.queued
        })
      )
      // the body is never read, so the connection cannot be reused
      response.setHeader('Connection', 'close')
      response.writeHead(503, {'Retry-After': '1'})
      response.end()
      return
    }

    admitted++

    const abortController = new AbortController()

    response.on('close', () => {
      if (!response.writableFinished) {
        abortController.abort()
      }
    })

    let outcome: RenderResult | undefined
    let renderAttempted = false

    try {
      const rawBody = await readBody(request, options.maxBodySize)

      if (rawBody === null) {
        metrics.countRejected('body_too_large')
        console.log(
          logfmt({
            time: new Date().toJSON(),
            status: 413,
            statusMessage: 'Request body too large',
            method: request.method,
            url: request.url,
            maxBodySize: options.maxBodySize
          })
        )
        response.setHeader('Connection', 'close')
        response.writeHead(413)
        response.end()
        return
      }

      const payload = parsePayload(rawBody)

      if (payload === null) {
        metrics.countRejected('bad_request')
        console.log(
          logfmt({
            time: new Date().toJSON(),
            status: 400,
            statusMessage: 'Request body must be JSON with a string "body"',
            method: request.method,
            url: request.url
          })
        )
        response.writeHead(400)
        response.end()
        return
      }

      const {body, url, labels, settings} = payload

      let slot: RenderSlot

      try {
        slot = await semaphore.acquire(abortController.signal)
      } catch (error) {
        if (!(error instanceof QueueRejectedError)) {
          throw error
        }

        if (error.reason === 'aborted') {
          metrics.countRejected('client_disconnected')
          console.log(
            logfmt({
              time: new Date().toJSON(),
              status: 499,
              statusMessage: 'Client disconnected while queued',
              url: url
            })
          )
          response.destroy()
          return
        }

        metrics.countRejected(error.reason)
        console.log(
          logfmt({
            time: new Date().toJSON(),
            status: 503,
            statusMessage: 'Hydrate server busy',
            reason: error.reason,
            url: url,
            active: semaphore.active,
            queued: semaphore.queued
          })
        )
        response.writeHead(503, {'Retry-After': '1'})
        response.end()
        return
      }

      if (abortController.signal.aborted) {
        slot.release()
        metrics.countRejected('client_disconnected')
        console.log(
          logfmt({
            time: new Date().toJSON(),
            status: 499,
            statusMessage: 'Client disconnected before rendering',
            url: url
          })
        )
        response.destroy()
        return
      }

      metrics.observeQueueWait(slot.waitMs / 1000)

      let renderOutcome: RenderOutcome
      const renderStartedAt = Date.now()
      let renderMs = 0

      try {
        renderAttempted = true
        // The slot is held until the worker can take the next render, including while a
        // replacement starts, so a granted slot never waits on a worker outside the queue budget.
        renderOutcome = await pool.run({body, url, labels, settings}, () => slot.release())
      } catch (error) {
        renderMs = Date.now() - renderStartedAt
        metrics.observeRenderDuration(renderMs / 1000)

        if (!(error instanceof WorkerRenderError) || error.reason !== 'timeout') {
          throw error
        }

        outcome = 'timeout'
        console.log(
          logfmt({
            time: new Date().toJSON(),
            status: 500,
            statusMessage: 'Hydration timeout',
            method: request.method,
            url: url,
            queueWaitMs: slot.waitMs,
            renderMs: renderMs,
            error: error.message
          })
        )
        response.statusCode = 500
        response.statusMessage = 'Hydration timeout'
        response.end()
        return
      }

      renderMs = Date.now() - renderStartedAt
      metrics.observeRenderDuration(renderMs / 1000)

      console.log(
        logfmt({
          time: new Date().toJSON(),
          buildId: renderOutcome.buildId,
          url: url,
          status: renderOutcome.httpStatus,
          queueWaitMs: slot.waitMs,
          renderMs: renderMs,
          diagnostics: renderOutcome.diagnostics
        })
      )

      if (renderOutcome.result !== 'ok') {
        outcome = renderOutcome.result
        const statusMessage = outcome === 'timeout' ? 'Hydration timeout' : 'Hydration error'
        console.log(
          logfmt({
            time: new Date().toJSON(),
            status: 500,
            statusMessage: statusMessage,
            method: request.method,
            url: request.url
          })
        )
        response.statusCode = 500
        response.statusMessage = statusMessage
        response.end()
        return
      }

      outcome = 'ok'

      response.writeHead(200, {'Content-Type': 'text/html'})
      response.write(renderOutcome.html ?? '')
      response.end()
    } catch (error) {
      if (!renderAttempted && abortController.signal.aborted) {
        metrics.countRejected('client_disconnected')
        console.log(
          logfmt({
            time: new Date().toJSON(),
            status: 499,
            statusMessage: 'Client disconnected while sending the request',
            method: request.method,
            url: request.url
          })
        )
        response.destroy()
        return
      }

      if (renderAttempted) {
        outcome = 'error'
      }

      console.log(
        logfmt({
          time: new Date().toJSON(),
          status: 500,
          error: error instanceof Error ? error.message : String(error)
        })
      )
      response.statusCode = 500
      response.end()
    } finally {
      admitted--
      if (outcome !== undefined) {
        metrics.countRender(outcome)
      }
    }
  })

  server.requestTimeout = options.requestTimeout
  server.headersTimeout = options.headersTimeout

  server.on('close', () => {
    metrics.close()
    void pool.close()
  })

  try {
    await Promise.race([pool.ready, startupFailed])
  } catch (error) {
    metrics.close()
    await pool.close()
    throw error
  }

  started = true

  return server
}
