import type { RenderConfig, RenderJob, RenderOutcome } from './render';
export declare const WORKER_STATES: readonly ['starting', 'idle', 'busy'];
export type WorkerState = (typeof WORKER_STATES)[number];
export declare const RESTART_REASONS: readonly ['timeout', 'max_renders', 'crash', 'startup_failure'];
export type RestartReason = (typeof RESTART_REASONS)[number];
/** A worker that fails to start this many times in a row is given up on. */
export declare const MAX_STARTUP_FAILURES = 3;
/** A worker that has not loaded the hydrate app after this many milliseconds failed to start. */
export declare const STARTUP_TIMEOUT_MS = 30000;
/**
 * A render that did not produce an outcome: the worker died (`crash`), was stopped because it ran
 * past the hard timeout (`timeout`), or there was no worker to run it (`unavailable`).
 */
export declare class WorkerRenderError extends Error {
    readonly reason: 'crash' | 'timeout' | 'unavailable';
    constructor(reason: 'crash' | 'timeout' | 'unavailable', message: string);
}
export interface WorkerPoolOptions {
    workerScript: string;
    size: number;
    /** Renders after which a worker is replaced, 0 to never replace it for that reason. */
    maxRenders: number;
    /** Old generation heap limit per worker in MB. */
    maxHeapMb: number;
    /** Milliseconds after which a render is stopped by terminating its worker. */
    hardTimeout: number;
    /** Milliseconds a worker may take to load the hydrate app, `STARTUP_TIMEOUT_MS` by default. */
    startupTimeout?: number;
    config: RenderConfig;
    onRestart?: (reason: RestartReason, error?: string) => void;
    /**
     * Called once a worker failed to start `MAX_STARTUP_FAILURES` times in a row. The pool cannot
     * render at full capacity anymore and does not try again: the process is meant to exit, so that
     * the container is restarted.
     */
    onGiveUp: (error: Error) => void;
}
export interface WorkerPool {
    /** Resolves once every worker has loaded the hydrate app, never if one is given up on. */
    ready: Promise<void>;
    /**
     * Runs a render on an idle worker. `onIdle` is called once that worker, or its replacement, can
     * take the next render, which is later than the render settles when the worker is replaced. It
     * is never called once that worker is given up on.
     */
    run: (job: RenderJob, onIdle: () => void) => Promise<RenderOutcome>;
    states: () => Record<WorkerState, number>;
    close: () => Promise<void>;
}
/**
 * A fixed number of render workers. Each one renders one request at a time, so the hydrate app's
 * CPU bound work runs off the main thread, which stays free to answer `/healthz` and `/metrics`.
 */
export declare const createWorkerPool: (options: WorkerPoolOptions) => WorkerPool;
