import {describe, it, expect, vi, beforeAll, beforeEach, afterEach} from 'vitest'
import type {Server} from 'http'
import * as net from 'net'
import {mkdtemp} from 'fs/promises'
import {writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join, resolve} from 'path'
import {BroadcastChannel} from 'worker_threads'
import {build} from 'esbuild'
import {createServer, type ServerOptions} from './server'
import {MAX_STARTUP_FAILURES} from './worker-pool'

/** Configures the fake `renderToString` of `test/fake-worker.ts`. */
interface FakeBehavior {
  /** What a worker started with this behavior does while loading. */
  startup?: 'ok' | 'throw' | 'hang'
  mode?: 'result' | 'echo' | 'block' | 'sleep' | 'spin' | 'throw' | 'exit' | 'oom'
  ms?: number
  html?: string
  httpStatus?: number | null
  diagnostics?: unknown[]
}

interface FakeCall {
  threadId: number
  html: string
  options: Record<string, unknown>
  attributesDuringHydration: Record<string, string>
  attributesAfterHydration: Record<string, string>
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

let workerScript: string
let behaviorFile: string

/** Changes what the fake `renderToString` does, also for workers started later. */
const setBehavior = (behavior: FakeBehavior) => writeFileSync(behaviorFile, JSON.stringify(behavior))

// A worker does not go through Vitest's transform, so the fake worker is bundled up front: it runs
// the real `runWorker` and render pipeline around a fake `renderToString`.
beforeAll(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hydrate-server-test-'))
  workerScript = join(directory, 'fake-worker.cjs')
  behaviorFile = join(directory, 'behavior.json')
  process.env.FAKE_RENDER_FILE = behaviorFile
  await build({
    entryPoints: [resolve(__dirname, '../test/fake-worker.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: workerScript,
    logLevel: 'silent'
  })
})

/** Collects the calls the fake workers report, in place of a `vi.fn` that cannot cross threads. */
const recordRenders = () => {
  const channel = new BroadcastChannel('fake-render')
  const calls: FakeCall[] = []
  const startListeners: Array<() => void> = []
  let concurrent = 0
  let peak = 0

  channel.onmessage = (event: any) => {
    const message = event.data
    if (message.type === 'start') {
      calls.push(message)
      concurrent++
      peak = Math.max(peak, concurrent)
      startListeners.splice(0).forEach(notify => notify())
    } else if (message.type === 'end') {
      concurrent--
    }
  }

  return {
    calls,
    get peak() {
      return peak
    },
    /** Resolves once the next render has started (or right away if one already has). */
    firstCall: () =>
      calls.length > 0 ? Promise.resolve() : new Promise<void>(resolve => startListeners.push(resolve)),
    nextCall: () => new Promise<void>(resolve => startListeners.push(resolve)),
    /** Lets every render in mode `block` finish, now and later. */
    releaseAll: () => channel.postMessage('release'),
    /** Calls are reported asynchronously: wait until those already made have arrived. */
    settle: () => sleep(50),
    close: () => channel.close()
  }
}

type Renders = ReturnType<typeof recordRenders>

const startServer = async (behavior: FakeBehavior = {}, options: ServerOptions = {}) => {
  setBehavior(behavior)
  const renders = recordRenders()
  const server = await createServer({workerScript, ...options})
  // Bind to the address the tests connect to: with the default dual stack bind, another local process
  // listening on 127.0.0.1 with the same port would receive the requests instead.
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('expected server to listen on a port')
  }
  return {server, baseUrl: `http://127.0.0.1:${address.port}`, renders}
}

const stopServer = (server: Server, renders: Renders) =>
  new Promise<void>(resolve => {
    renders.releaseAll()
    renders.close()
    server.close(() => resolve())
    server.closeAllConnections()
  })

const postPage = (baseUrl: string, init: RequestInit = {}) =>
  fetch(baseUrl, {
    method: 'POST',
    body: JSON.stringify({body: '<p>hi</p>', url: '/page', labels: {}, settings: {}}),
    ...init
  })

const metricsOf = async (baseUrl: string) => (await fetch(`${baseUrl}/metrics`)).text()

const timeoutDiagnostic = {
  level: 'error',
  type: 'build',
  header: 'Hydrate Error',
  messageText: 'Hydrate exceeded timeout, waiting on: <my-component>',
  lines: []
}

describe('createServer', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    consoleLogSpy.mockRestore()
  })

  it('responds to GET /healthz with 200 ok without touching renderToString', async () => {
    const {server, baseUrl, renders} = await startServer()

    try {
      const response = await fetch(`${baseUrl}/healthz`)
      const body = await response.text()

      expect(response.status).toBe(200)
      expect(body).toBe('ok')
      await renders.settle()
      expect(renders.calls).toHaveLength(0)
    } finally {
      await stopServer(server, renders)
    }
  })

  it('responds with 405 for any non-POST request other than GET /healthz', async () => {
    const {server, baseUrl, renders} = await startServer()

    try {
      const [getOther, put] = await Promise.all([fetch(`${baseUrl}/some-path`), fetch(baseUrl, {method: 'PUT'})])

      expect(getOther.status).toBe(405)
      expect(put.status).toBe(405)
      await renders.settle()
      expect(renders.calls).toHaveLength(0)
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('status=405'))
    } finally {
      await stopServer(server, renders)
    }
  })

  it('responds with 400 and no body when the request body is not valid JSON', async () => {
    const {server, baseUrl, renders} = await startServer()

    try {
      const response = await fetch(baseUrl, {method: 'POST', body: 'not-json'})
      const body = await response.text()

      expect(response.status).toBe(400)
      expect(body).toBe('')
      await renders.settle()
      expect(renders.calls).toHaveLength(0)
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('status=400'))
    } finally {
      await stopServer(server, renders)
    }
  })

  it.each([
    ['a missing body', {url: '/page'}],
    ['a non-string body', {body: 42, url: '/page'}],
    ['a JSON array', ['<p>hi</p>']],
    ['JSON null', null]
  ])('responds with 400 for %s', async (_case, payload) => {
    const {server, baseUrl, renders} = await startServer()

    try {
      const response = await fetch(baseUrl, {method: 'POST', body: JSON.stringify(payload)})

      expect(response.status).toBe(400)
      await renders.settle()
      expect(renders.calls).toHaveLength(0)

      const metricsBody = await metricsOf(baseUrl)

      expect(metricsBody).toContain('hydrate_requests_rejected_total{reason="bad_request"} 1')
    } finally {
      await stopServer(server, renders)
    }
  })

  it('responds with 500 and no body when renderToString reports a non-200 httpStatus', async () => {
    const {server, baseUrl, renders} = await startServer({httpStatus: 404, html: '<p>nope</p>'})

    try {
      const response = await fetch(baseUrl, {
        method: 'POST',
        body: JSON.stringify({body: '<p>hi</p>', url: '/page', labels: {}, settings: {}})
      })
      const body = await response.text()

      expect(response.status).toBe(500)
      expect(body).toBe('')
    } finally {
      await stopServer(server, renders)
    }
  })

  it('passes url, labels and settings through to the worker and returns a full document as-is', async () => {
    const inputHtml =
      '<html><head><title>t</title></head><body><esi:include src="/frag" />Hello&nbsp;World</body></html>'
    const {server, baseUrl, renders} = await startServer({mode: 'echo'})

    try {
      const response = await fetch(baseUrl, {
        method: 'POST',
        body: JSON.stringify({
          body: inputHtml,
          url: '/page',
          labels: {greeting: 'hi'},
          settings: {theme: 'dark'}
        })
      })
      const responseHtml = await response.text()

      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('text/html')
      expect(responseHtml).toBe(inputHtml)

      await renders.settle()
      expect(renders.calls).toHaveLength(1)
      const [call] = renders.calls
      expect(call?.html).not.toContain('<esi:include')
      expect(call?.html).not.toContain('&nbsp;')
      expect(call?.options).toMatchObject({prettyHtml: false, url: '/page', runtimeLogging: true})
      expect(call?.attributesDuringHydration).toEqual({
        'data-nlx-ssr-labels': JSON.stringify({greeting: 'hi'}),
        'data-nlx-ssr-settings': JSON.stringify({theme: 'dark'})
      })
      expect(call?.attributesAfterHydration).toEqual({})

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('url=/page'))
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('status=200'))
    } finally {
      await stopServer(server, renders)
    }
  })

  it('extracts head+body as a fragment when the input is not a full document, and strips the injected meta charset', async () => {
    const {server, baseUrl, renders} = await startServer({
      html: '<html><head><meta charset="utf-8"><title>t</title></head><body><p>Hi</p></body></html>'
    })

    try {
      const response = await fetch(baseUrl, {
        method: 'POST',
        body: JSON.stringify({body: '<p>Hi</p>', url: '/page', labels: {}, settings: {}})
      })
      const responseHtml = await response.text()

      expect(response.status).toBe(200)
      expect(responseHtml).not.toContain('<html')
      expect(responseHtml).not.toContain('meta charset')
      expect(responseHtml).toContain('<title>t</title>')
      expect(responseHtml).toContain('<p>Hi</p>')
    } finally {
      await stopServer(server, renders)
    }
  })

  it('keeps the injected meta charset in the fragment when the original input already had one', async () => {
    const {server, baseUrl, renders} = await startServer({
      html: '<html><head><meta charset="utf-8"><title>t</title></head><body><p>Hi</p></body></html>'
    })

    try {
      const response = await fetch(baseUrl, {
        method: 'POST',
        body: JSON.stringify({
          body: '<meta charset="UTF-8"><p>Hi</p>',
          url: '/page',
          labels: {},
          settings: {}
        })
      })
      const responseHtml = await response.text()

      expect(response.status).toBe(200)
      expect(responseHtml).toContain('meta charset="utf-8"')
    } finally {
      await stopServer(server, renders)
    }
  })
})

describe('createServer render concurrency', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    consoleLogSpy.mockRestore()
  })

  it('never runs more renders at once than maxConcurrency, even under 30 parallel requests', async () => {
    const {server, baseUrl, renders} = await startServer(
      {mode: 'sleep', ms: 5},
      {maxConcurrency: 1, maxQueue: 64, queueWaitTimeout: 10_000}
    )

    try {
      const responses = await Promise.all(Array.from({length: 30}, () => postPage(baseUrl)))

      expect(responses.every(response => response.status === 200)).toBe(true)
      await renders.settle()
      expect(renders.calls).toHaveLength(30)
      expect(renders.peak).toBe(1)
    } finally {
      await stopServer(server, renders)
    }
  })

  it('runs up to maxConcurrency renders at the same time, each in its own worker', async () => {
    const {server, baseUrl, renders} = await startServer(
      {mode: 'block'},
      {maxConcurrency: 2, maxQueue: 8, queueWaitTimeout: 10_000}
    )

    try {
      const both = [postPage(baseUrl), postPage(baseUrl)]
      while (renders.calls.length < 2) {
        await renders.nextCall()
      }

      expect(renders.peak).toBe(2)
      expect(new Set(renders.calls.map(call => call.threadId)).size).toBe(2)

      renders.releaseAll()
      expect((await Promise.all(both)).map(response => response.status)).toEqual([200, 200])
    } finally {
      await stopServer(server, renders)
    }
  })

  it('passes the configured hydrate timeout to renderToString', async () => {
    const {server, baseUrl, renders} = await startServer({}, {hydrateTimeout: 3000})

    try {
      await postPage(baseUrl)
      await renders.settle()

      expect(renders.calls).toHaveLength(1)
      expect(renders.calls[0]?.options).toMatchObject({timeout: 3000})
    } finally {
      await stopServer(server, renders)
    }
  })

  it('passes the configured excluded components and removeUnusedStyles to renderToString', async () => {
    const {server, baseUrl, renders} = await startServer(
      {},
      {excludeComponents: ['my-button', 'my-wrapper'], removeUnusedStyles: false}
    )

    try {
      await postPage(baseUrl)
      await renders.settle()

      expect(renders.calls).toHaveLength(1)
      expect(renders.calls[0]?.options).toMatchObject({
        excludeComponents: ['my-button', 'my-wrapper'],
        removeUnusedStyles: false
      })
    } finally {
      await stopServer(server, renders)
    }
  })

  it('responds with 503 and Retry-After when the queue is full', async () => {
    const {server, baseUrl, renders} = await startServer(
      {mode: 'block'},
      {maxConcurrency: 1, maxQueue: 0, queueWaitTimeout: 10_000}
    )

    try {
      const blocking = postPage(baseUrl)
      await renders.firstCall()

      const rejected = await postPage(baseUrl)

      expect(rejected.status).toBe(503)
      expect(rejected.headers.get('retry-after')).toBe('1')
      await renders.settle()
      expect(renders.calls).toHaveLength(1)

      renders.releaseAll()
      expect((await blocking).status).toBe(200)
    } finally {
      await stopServer(server, renders)
    }
  })

  it('responds with 503 when the queue wait budget is exhausted', async () => {
    const {server, baseUrl, renders} = await startServer(
      {mode: 'block'},
      {maxConcurrency: 1, maxQueue: 8, queueWaitTimeout: 50}
    )

    try {
      const blocking = postPage(baseUrl)
      await renders.firstCall()

      const timedOut = await postPage(baseUrl)

      expect(timedOut.status).toBe(503)
      await renders.settle()
      expect(renders.calls).toHaveLength(1)
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('reason=queue_timeout'))

      renders.releaseAll()
      await blocking
    } finally {
      await stopServer(server, renders)
    }
  })

  it('keeps /healthz and /metrics reachable while every render slot is busy', async () => {
    const {server, baseUrl, renders} = await startServer(
      {mode: 'block'},
      {maxConcurrency: 1, maxQueue: 8, queueWaitTimeout: 10_000}
    )

    try {
      const blocking = postPage(baseUrl)
      await renders.firstCall()

      const [health, metrics] = await Promise.all([fetch(`${baseUrl}/healthz`), fetch(`${baseUrl}/metrics`)])
      const metricsBody = await metrics.text()

      expect(health.status).toBe(200)
      expect(await health.text()).toBe('ok')
      expect(metrics.status).toBe(200)
      expect(metrics.headers.get('content-type')).toContain('text/plain')
      expect(metricsBody).toContain('hydrate_renders_active 1')
      expect(metricsBody).toContain('hydrate_workers{state="busy"} 1')

      renders.releaseAll()
      await blocking
    } finally {
      await stopServer(server, renders)
    }
  })

  it('answers /healthz right away while a render blocks its worker synchronously', async () => {
    const {server, baseUrl, renders} = await startServer({mode: 'spin', ms: 1500}, {maxConcurrency: 1})

    try {
      const spinning = postPage(baseUrl)
      await renders.firstCall()

      const startedAt = Date.now()
      const health = await fetch(`${baseUrl}/healthz`)

      expect(health.status).toBe(200)
      expect(Date.now() - startedAt).toBeLessThan(200)
      expect((await spinning).status).toBe(200)
    } finally {
      await stopServer(server, renders)
    }
  })

  it('reports render outcomes and rejections on /metrics', async () => {
    const {server, baseUrl, renders} = await startServer({httpStatus: 404}, {maxBodySize: 128})

    try {
      expect((await postPage(baseUrl)).status).toBe(500)
      expect((await fetch(baseUrl, {method: 'POST', body: 'x'.repeat(300)})).status).toBe(413)

      const metricsBody = await metricsOf(baseUrl)

      expect(metricsBody).toContain('hydrate_renders_total{result="hydration_error"} 1')
      expect(metricsBody).toContain('hydrate_requests_rejected_total{reason="body_too_large"} 1')
    } finally {
      await stopServer(server, renders)
    }
  })

  it.each([
    ['without a status', null],
    ['with a status of 200 from a meta tag', 200]
  ])('counts a render that exceeded the hydrate timeout %s as timeout', async (_case, httpStatus) => {
    const {server, baseUrl, renders} = await startServer({
      httpStatus,
      html: '<p>half rendered</p>',
      diagnostics: [timeoutDiagnostic]
    })

    try {
      const response = await postPage(baseUrl)

      expect(response.status).toBe(500)
      expect(response.statusText).toBe('Hydration timeout')
      expect(await response.text()).toBe('')

      const metricsBody = await metricsOf(baseUrl)

      expect(metricsBody).toContain('hydrate_renders_total{result="timeout"} 1')
      expect(metricsBody).toContain('hydrate_renders_total{result="hydration_error"} 0')
      expect(metricsBody).toContain('hydrate_renders_total{result="ok"} 0')
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('statusMessage="Hydration timeout"'))
    } finally {
      await stopServer(server, renders)
    }
  })

  it('counts a failed render as timeout when it took the whole hydrate timeout, whatever the diagnostic says', async () => {
    const {server, baseUrl, renders} = await startServer({mode: 'sleep', ms: 30, httpStatus: 500}, {hydrateTimeout: 20})

    try {
      expect((await postPage(baseUrl)).statusText).toBe('Hydration timeout')

      const metricsBody = await metricsOf(baseUrl)

      expect(metricsBody).toContain('hydrate_renders_total{result="timeout"} 1')
    } finally {
      await stopServer(server, renders)
    }
  })

  it('answers other hydration errors with the status message Hydration error', async () => {
    const {server, baseUrl, renders} = await startServer({httpStatus: 404})

    try {
      expect((await postPage(baseUrl)).statusText).toBe('Hydration error')
    } finally {
      await stopServer(server, renders)
    }
  })

  it('responds with 413 for a body larger than maxBodySize without rendering', async () => {
    const {server, baseUrl, renders} = await startServer({}, {maxBodySize: 64})

    try {
      const response = await fetch(baseUrl, {method: 'POST', body: 'x'.repeat(200)})

      expect(response.status).toBe(413)
      await renders.settle()
      expect(renders.calls).toHaveLength(0)
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('status=413'))
    } finally {
      await stopServer(server, renders)
    }
  })

  it('responds with 413 for an oversized chunked body that announces no length', async () => {
    const {server, baseUrl, renders} = await startServer({}, {maxBodySize: 64})

    try {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('x'.repeat(200)))
          controller.close()
        }
      })

      const response = await fetch(baseUrl, {method: 'POST', body, duplex: 'half'} as RequestInit)

      expect(response.status).toBe(413)
      await renders.settle()
      expect(renders.calls).toHaveLength(0)
    } finally {
      await stopServer(server, renders)
    }
  })

  it('drops a queued request instead of rendering it once the caller has disconnected', async () => {
    const {server, baseUrl, renders} = await startServer(
      {mode: 'block'},
      {maxConcurrency: 1, maxQueue: 8, queueWaitTimeout: 10_000}
    )

    try {
      const blocking = postPage(baseUrl)
      await renders.firstCall()

      const abortController = new AbortController()
      const abandoned = postPage(baseUrl, {signal: abortController.signal})

      await sleep(20)
      abortController.abort()
      await expect(abandoned).rejects.toThrow()
      await sleep(20)

      renders.releaseAll()
      expect((await blocking).status).toBe(200)
      await renders.settle()

      expect(renders.calls).toHaveLength(1)
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('status=499'))
    } finally {
      await stopServer(server, renders)
    }
  })

  it('stops without rendering when the caller disconnects while still uploading the body', async () => {
    const {server, baseUrl, renders} = await startServer()

    try {
      const {port} = new URL(baseUrl)
      const socket = net.connect(Number(port), '127.0.0.1')
      await new Promise<void>(resolve => socket.once('connect', resolve))

      socket.write('POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\n{"body":"<p>')
      await sleep(20)
      socket.destroy()
      await renders.settle()

      expect(renders.calls).toHaveLength(0)
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('status=499'))
      expect((await fetch(`${baseUrl}/healthz`)).status).toBe(200)
    } finally {
      await stopServer(server, renders)
    }
  })

  it('responds with 503 without reading the body while stalled uploads use up the queue capacity', async () => {
    const {server, baseUrl, renders} = await startServer({}, {maxConcurrency: 1, maxQueue: 1})

    const {port} = new URL(baseUrl)
    const stalled = await Promise.all(
      [1, 2].map(async () => {
        const socket = net.connect(Number(port), '127.0.0.1')
        await new Promise<void>(resolve => socket.once('connect', resolve))
        socket.write('POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\n{"body":"<p>')
        return socket
      })
    )

    try {
      await sleep(20)

      const rejected = await postPage(baseUrl)

      expect(rejected.status).toBe(503)
      expect(rejected.headers.get('retry-after')).toBe('1')
      expect(rejected.headers.get('connection')).toBe('close')
      await renders.settle()
      expect(renders.calls).toHaveLength(0)
      expect(await metricsOf(baseUrl)).toContain('hydrate_requests_rejected_total{reason="too_many_requests"} 1')

      stalled.forEach(socket => socket.destroy())
      await sleep(20)

      expect((await postPage(baseUrl)).status).toBe(200)
    } finally {
      stalled.forEach(socket => socket.destroy())
      await stopServer(server, renders)
    }
  })

  it('logs a warning when the configured options are inconsistent', async () => {
    const {server, renders} = await startServer({}, {headersTimeout: 8000, requestTimeout: 6000})

    try {
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('level=warn'))
      expect(server.headersTimeout).toBe(6000)
    } finally {
      await stopServer(server, renders)
    }
  })
})

describe('createServer render workers', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    consoleLogSpy.mockRestore()
  })

  it('stops a render that never yields after the hydrate timeout and replaces its worker', async () => {
    const {server, baseUrl, renders} = await startServer(
      {mode: 'spin', ms: 5000},
      {maxConcurrency: 1, hydrateTimeout: 200}
    )

    try {
      const startedAt = Date.now()
      const response = await postPage(baseUrl)

      expect(response.status).toBe(500)
      expect(response.statusText).toBe('Hydration timeout')
      expect(Date.now() - startedAt).toBeLessThan(1500)

      const metricsBody = await metricsOf(baseUrl)
      expect(metricsBody).toContain('hydrate_renders_total{result="timeout"} 1')
      expect(metricsBody).toContain('hydrate_worker_restarts_total{reason="timeout"} 1')

      // the replacement takes the next render
      setBehavior({})
      expect((await postPage(baseUrl)).status).toBe(200)
      await renders.settle()
      expect(new Set(renders.calls.map(call => call.threadId)).size).toBe(2)
    } finally {
      await stopServer(server, renders)
    }
  })

  it('replaces the worker after a render that ran into the Stencil timeout', async () => {
    const {server, baseUrl, renders} = await startServer({diagnostics: [timeoutDiagnostic]}, {maxConcurrency: 1})

    try {
      expect((await postPage(baseUrl)).status).toBe(500)
      expect((await postPage(baseUrl)).status).toBe(500)
      await renders.settle()

      expect(renders.calls[0]?.threadId).not.toBe(renders.calls[1]?.threadId)
      expect(await metricsOf(baseUrl)).toContain('hydrate_worker_restarts_total{reason="timeout"} 2')
    } finally {
      await stopServer(server, renders)
    }
  })

  it('replaces a worker after workerMaxRenders renders', async () => {
    const {server, baseUrl, renders} = await startServer({}, {maxConcurrency: 1, workerMaxRenders: 2})

    try {
      for (let request = 0; request < 3; request++) {
        expect((await postPage(baseUrl)).status).toBe(200)
      }
      await renders.settle()

      const [first, second, third] = renders.calls.map(call => call.threadId)
      expect(first).toBe(second)
      expect(third).not.toBe(first)
      expect(await metricsOf(baseUrl)).toContain('hydrate_worker_restarts_total{reason="max_renders"} 1')
    } finally {
      await stopServer(server, renders)
    }
  })

  it('answers 500 when renderToString throws and keeps the worker', async () => {
    const {server, baseUrl, renders} = await startServer({mode: 'throw'}, {maxConcurrency: 1})

    try {
      expect((await postPage(baseUrl)).status).toBe(500)
      expect((await postPage(baseUrl)).status).toBe(500)
      await renders.settle()

      expect(renders.calls[0]?.threadId).toBe(renders.calls[1]?.threadId)
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('error="render exploded"'))
      const metricsBody = await metricsOf(baseUrl)
      expect(metricsBody).toContain('hydrate_renders_total{result="error"} 2')
      expect(metricsBody).toContain('hydrate_worker_restarts_total{reason="crash"} 0')
    } finally {
      await stopServer(server, renders)
    }
  })

  it.each([
    ['exits', {mode: 'exit'} as FakeBehavior, {}],
    ['runs out of its heap limit', {mode: 'oom'} as FakeBehavior, {workerMaxHeapMb: 32}]
  ])(
    'answers 500 when the worker %s during a render and replaces it',
    async (_case, behavior, options) => {
      const {server, baseUrl, renders} = await startServer(behavior, {maxConcurrency: 1, ...options})

      try {
        expect((await postPage(baseUrl)).status).toBe(500)
        expect(await metricsOf(baseUrl)).toContain('hydrate_renders_total{result="error"} 1')

        setBehavior({})
        expect((await postPage(baseUrl)).status).toBe(200)
        expect(await metricsOf(baseUrl)).toContain('hydrate_worker_restarts_total{reason="crash"} 1')
        expect((await fetch(`${baseUrl}/healthz`)).status).toBe(200)
      } finally {
        await stopServer(server, renders)
      }
    },
    20_000
  )

  it('rejects once a worker failed to start too often in a row', async () => {
    setBehavior({startup: 'throw'})

    await expect(createServer({workerScript, maxConcurrency: 2})).rejects.toThrow(
      `failed to start ${MAX_STARTUP_FAILURES} times in a row: broken bundle`
    )
    expect(
      consoleLogSpy.mock.calls.filter(([line]: string[]) => line.includes('reason=startup_failure')).length
    ).toBeGreaterThanOrEqual(MAX_STARTUP_FAILURES)
  })

  it('counts a worker that hangs while loading as a failed start', async () => {
    setBehavior({startup: 'hang'})

    await expect(createServer({workerScript, maxConcurrency: 1, workerStartupTimeout: 200})).rejects.toThrow(
      `failed to start ${MAX_STARTUP_FAILURES} times in a row`
    )
  })

  it('emits error on the server once a replacement worker cannot be started anymore', async () => {
    const {server, baseUrl, renders} = await startServer({}, {maxConcurrency: 1, workerMaxRenders: 1})

    try {
      const giveUp = new Promise<Error>(resolve => server.once('error', resolve))
      setBehavior({startup: 'throw'})

      // the worker is replaced after this render, and its replacement fails to start
      expect((await postPage(baseUrl)).status).toBe(200)

      expect((await giveUp).message).toContain(`failed to start ${MAX_STARTUP_FAILURES} times in a row`)
      expect((await fetch(`${baseUrl}/healthz`)).status).toBe(200)
    } finally {
      await stopServer(server, renders)
    }
  })
})
