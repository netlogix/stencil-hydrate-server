/**
 * Render worker for the server tests: the real `runWorker` around a fake `renderToString`.
 *
 * A worker cannot be handed a test's closure, so the fake is configured through the JSON file
 * named by `FAKE_RENDER_FILE`, read on every render so that a test can change it for workers that
 * are started later, and reports every call on the `fake-render` BroadcastChannel.
 * Renders in mode `block` wait until the test posts `release` on that channel.
 */
import {readFileSync} from 'fs'
import {BroadcastChannel, threadId} from 'worker_threads'
import {runWorker} from '../src/worker'

interface FakeBehavior {
  /** What a worker started with this behavior does while loading. */
  startup?: 'ok' | 'throw' | 'hang'
  mode?: 'result' | 'echo' | 'block' | 'sleep' | 'spin' | 'throw' | 'exit' | 'oom'
  ms?: number
  html?: string
  httpStatus?: number
  diagnostics?: unknown[]
}

const channel = new BroadcastChannel('fake-render')
let released = false
const waiting: Array<() => void> = []

channel.onmessage = (event: any) => {
  if (event.data === 'release') {
    released = true
    waiting.splice(0).forEach(resolve => resolve())
  }
}
;(channel as any).unref?.()

const loadBehavior = (): FakeBehavior => JSON.parse(readFileSync(process.env.FAKE_RENDER_FILE!, 'utf8'))

const startup = loadBehavior().startup

if (startup === 'throw') {
  throw new Error('broken bundle')
}

const start = startup === 'hang' ? () => setInterval(() => undefined, 1000) : runWorker

start(async (html: string, options: any = {}) => {
  const behavior = loadBehavior()

  const attributes: Record<string, string> = {}
  const fakeDocument = {
    body: {
      setAttribute: (name: string, value: string) => (attributes[name] = value),
      removeAttribute: (name: string) => delete attributes[name]
    }
  }
  options.beforeHydrate?.(fakeDocument)
  const attributesDuringHydration = {...attributes}
  options.afterHydrate?.(fakeDocument)

  const {beforeHydrate, afterHydrate, ...plainOptions} = options
  channel.postMessage({
    type: 'start',
    threadId,
    html,
    options: plainOptions,
    attributesDuringHydration,
    attributesAfterHydration: {...attributes}
  })

  try {
    switch (behavior.mode) {
      case 'block':
        if (!released) {
          await new Promise<void>(resolve => waiting.push(resolve))
        }
        break
      case 'sleep':
        await new Promise(resolve => setTimeout(resolve, behavior.ms ?? 0))
        break
      case 'spin': {
        const until = Date.now() + (behavior.ms ?? 0)
        while (Date.now() < until) {
          // a synchronous render that never yields
        }
        break
      }
      case 'throw':
        throw new Error('render exploded')
      case 'exit':
        process.exit(1)
      case 'oom': {
        const hoard: string[][] = []
        for (;;) {
          hoard.push(new Array(100_000).fill('x'.repeat(16) + hoard.length))
        }
      }
    }
  } finally {
    channel.postMessage({type: 'end', threadId})
  }

  return {
    buildId: 'build-1',
    diagnostics: (behavior.diagnostics ?? []) as any,
    httpStatus: behavior.httpStatus ?? 200,
    html:
      behavior.mode === 'echo'
        ? html
        : (behavior.html ?? `<html><head></head><body><p data-thread="${threadId}">hi</p></body></html>`)
  } as any
})
