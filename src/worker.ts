import {parentPort, workerData} from 'worker_threads'
import {renderPage, type RenderConfig, type RenderJob, type RenderOutcome, type RenderToString} from './render'

/** Main thread → worker. */
export interface RenderRequestMessage {
  id: number
  job: RenderJob
}

/** Worker → main thread. */
export type WorkerMessage =
  {type: 'ready'} | {type: 'done'; id: number; outcome: RenderOutcome} | {type: 'failed'; id: number; error: string}

/** What the pool hands every worker it starts. */
export interface WorkerData {
  config: RenderConfig
}

/**
 * Entry point of a render worker. Called by the generated `index.js` once the hydrate app is
 * loaded, so the `ready` message tells the pool that the bundle has been evaluated.
 */
export const runWorker = (renderToString: RenderToString) => {
  if (parentPort === null) {
    throw new Error('runWorker must be called inside a worker thread')
  }

  const port = parentPort
  const {config} = workerData as WorkerData

  port.on('message', async ({id, job}: RenderRequestMessage) => {
    let message: WorkerMessage

    try {
      message = {type: 'done', id, outcome: await renderPage(renderToString, job, config)}
    } catch (error) {
      message = {type: 'failed', id, error: error instanceof Error ? error.message : String(error)}
    }

    port.postMessage(message)
  })

  port.postMessage({type: 'ready'} satisfies WorkerMessage)
}
