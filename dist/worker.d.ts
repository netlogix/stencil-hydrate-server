import { type RenderConfig, type RenderJob, type RenderOutcome, type RenderToString } from './render';
/** Main thread → worker. */
export interface RenderRequestMessage {
    id: number;
    job: RenderJob;
}
/** Worker → main thread. */
export type WorkerMessage = {
    type: 'ready';
} | {
    type: 'done';
    id: number;
    outcome: RenderOutcome;
} | {
    type: 'failed';
    id: number;
    error: string;
};
/** What the pool hands every worker it starts. */
export interface WorkerData {
    config: RenderConfig;
}
/**
 * Entry point of a render worker. Called by the generated `index.js` once the hydrate app is
 * loaded, so the `ready` message tells the pool that the bundle has been evaluated.
 */
export declare const runWorker: (renderToString: RenderToString) => void;
