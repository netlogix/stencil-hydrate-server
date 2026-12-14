import * as http from 'http';
import { type ServerOptions } from './options';
export type { ServerOptions } from './options';
export { runWorker } from './worker';
export interface CreateServerOptions extends ServerOptions {
    /** Script every render worker runs: it loads the hydrate app and calls `runWorker`. */
    workerScript: string;
    /** Milliseconds a worker may take to load the hydrate app, 30 s by default. */
    workerStartupTimeout?: number;
}
/**
 * Grace on top of the hydrate timeout before a render that never yields is stopped by terminating
 * its worker. Stencil's timeout only covers hydration: serializing the document and cutting out
 * the fragment come after it, and take up to about a second for a 2 MB document with 1 CPU.
 */
export declare const HARD_TIMEOUT_GRACE_MS = 1000;
/**
 * Starts the render workers and resolves with the HTTP server once they have loaded the hydrate
 * app, so that the server only starts listening when it can render.
 *
 * Rejects when a worker cannot be started, and emits `error` on the server when that happens
 * later: the process should exit then, so that the container gets restarted.
 */
export declare const createServer: ({ workerScript, workerStartupTimeout, ...serverOptions }: CreateServerOptions) => Promise<http.Server>;
