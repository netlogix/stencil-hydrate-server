import * as http from 'http';
import { type ServerOptions } from './options';
export type { ServerOptions } from './options';
export { runWorker } from './worker';
export interface CreateServerOptions extends ServerOptions {
    /** Script every render worker runs: it loads the hydrate app and calls `runWorker`. */
    workerScript: string;
}
/**
 * Grace on top of the hydrate timeout before a render that never yields is stopped by terminating
 * its worker. Stencil's own timeout normally ends a render first and needs a moment to report it.
 */
export declare const HARD_TIMEOUT_GRACE_MS = 250;
/**
 * Starts the render workers and resolves with the HTTP server once they have loaded the hydrate
 * app, so that the server only starts listening when it can render.
 */
export declare const createServer: ({ workerScript, ...serverOptions }: CreateServerOptions) => Promise<http.Server>;
