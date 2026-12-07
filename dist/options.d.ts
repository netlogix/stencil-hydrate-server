/**
 * Configuration for the hydrate server.
 *
 * Every option can be set programmatically, via an environment variable or left at its default,
 * in that order of precedence. The generated `index.js` of the output target calls `createServer`
 * without options, so in a container deployment the environment variables are the way in.
 */
export interface ServerOptions {
    /**
     * Number of render workers. Each worker renders one request at a time, so this is also the
     * maximum number of renders running at the same time.
     */
    maxConcurrency?: number;
    /** Maximum number of requests allowed to wait for a render slot. */
    maxQueue?: number;
    /** Milliseconds a request may wait for a render slot before it is answered with 503. */
    queueWaitTimeout?: number;
    /** Milliseconds a single render may take, passed to Stencil as `timeout`. */
    hydrateTimeout?: number;
    /**
     * Milliseconds for `server.requestTimeout`: how long a client may take to send the complete
     * request. Protects against slow or stalled uploads. It does not limit how long a render takes.
     */
    requestTimeout?: number;
    /** Milliseconds for `server.headersTimeout`: how long a client may take to send the headers. */
    headersTimeout?: number;
    /** Maximum accepted request body size in bytes. Larger bodies are answered with 413. */
    maxBodySize?: number;
    /**
     * Tag names of components that Stencil leaves unrendered on the server, passed to Stencil as
     * `excludeComponents`. They stay plain elements in the response and are rendered by the client.
     * The environment variable takes a comma separated list.
     */
    excludeComponents?: string[];
    /** Renders after which a worker is replaced by a fresh one, 0 to never replace it for that reason. */
    workerMaxRenders?: number;
    /**
     * Old generation heap limit per worker in MB. A worker that exceeds it dies on its own and is
     * replaced, instead of taking the whole process down. Derived from the container's memory limit
     * when not set, see `deriveWorkerMaxHeapMb`.
     */
    workerMaxHeapMb?: number;
    /**
     * Whether Stencil strips CSS rules that match nothing in the rendered page. Turning it off saves
     * CPU per render at the cost of larger responses. The environment variable takes `false` or `0`.
     */
    removeUnusedStyles?: boolean;
}
export type ResolvedServerOptions = Required<ServerOptions>;
export declare const DEFAULT_SERVER_OPTIONS: ResolvedServerOptions;
/** Memory kept back for the main thread and each worker's memory outside its old generation heap. */
export declare const MAIN_THREAD_RESERVE_MB = 64;
/** Share of a worker's part of the memory limit given to its old generation heap. */
export declare const WORKER_HEAP_SHARE = 0.75;
/** Below this heap limit per worker the configured concurrency most likely does not fit. */
export declare const MINIMUM_WORKER_HEAP_MB = 192;
export declare const ENV_VARIABLE_NAMES: Record<keyof ServerOptions, string>;
export interface OptionResolution {
    options: ResolvedServerOptions;
    warnings: string[];
}
/**
 * Resolves the effective configuration and collects human readable warnings.
 *
 * Warnings are returned rather than logged so that this module stays free of side effects and
 * the caller can route them through its own logging.
 */
export declare const resolveServerOptions: (options?: ServerOptions, env?: Record<string, string | undefined>, 
/** The container's memory limit in bytes, see `detectMemoryLimit`. */
memoryLimit?: number) => OptionResolution;
/**
 * The memory limit of the container (cgroup), or `undefined` without one. Depending on platform
 * and Node version "no limit" comes back as 0, as `undefined` or as a huge number, so anything not
 * below the machine's memory counts as no limit.
 */
export declare const detectMemoryLimit: () => number | undefined;
/**
 * Splits the memory limit between the workers. `maxOldGenerationSizeMb` only caps the old
 * generation heap, while a worker also needs young generation, code space and buffers, so each
 * worker's heap gets only a share of its part.
 */
export declare const deriveWorkerMaxHeapMb: (memoryLimit: number, workers: number) => number;
/**
 * Checks that the options are consistent with each other and corrects them where they are not.
 *
 * Node only enforces `headersTimeout <= requestTimeout` when both are passed to the `http.Server`
 * constructor, not when they are assigned afterwards as done here. A larger `headersTimeout` would
 * silently have no effect, so it is clamped to `requestTimeout` instead.
 */
export declare const validateServerOptions: (options: ResolvedServerOptions) => string[];
