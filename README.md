# @netlogix/stencil-hydrate-server

A Stencil output target to generate server for hydrating components.

## Usage

To use this output target, add it to your `stencil.config.ts`:

```typescript
import {Config} from '@stencil/core'
import {hydrateServerOutputTarget} from '@netlogix/stencil-hydrate-server'

export const config: Config = {
  // ...
  outputTargets: [
    // ... other output targets
    {
      type: 'dist-hydrate-script',
      dir: 'dist/hydrate'
    },
    hydrateServerOutputTarget({
      dir: 'dist/hydrate-server'
    })
  ]
  // ...
}
```

This will generate server code for hydrating your Stencil components. You can then use the generated code to render your components on the server and send the HTML to the client for faster page load times.

For more information on how to use Stencil output targets, please refer to the [Stencil documentation](https://stenciljs.com/docs/output-targets).

## Upgrading to 2.0.0

Version 2.0.0 changes how the generated server behaves under load. No code changes are required,
but responses other than `200` become more frequent:

| Status | When                                                                                   |
| ------ | -------------------------------------------------------------------------------------- |
| `503`  | No render slot became free within `HYDRATE_QUEUE_WAIT_TIMEOUT`, or the queue is full   |
| `503`  | More requests than render slots plus queue entries are being received at the same time |
| `413`  | The request body is larger than `HYDRATE_MAX_BODY_SIZE` (default 2 MiB)                |
| `400`  | The request body is not JSON with a string `body` (previously `500`)                   |
| `500`  | The render exceeded `HYDRATE_TIMEOUT`, now 3.5 seconds instead of Stencil's 15 seconds |

If your caller already falls back to the un-hydrated HTML on any status other than `200`, nothing
needs to change. The page is then rendered on the client only, slower but intact. Otherwise, add
that fallback before upgrading.

Check these for your deployment:

- Stencil 4.45.0 or later in the project that builds the hydrate app, see
  [Renders that exceed the timeout](#renders-that-exceed-the-timeout).
- `HYDRATE_CONCURRENCY` against the container's memory limit, see
  [Deployment recommendations](#deployment-recommendations).
- `HYDRATE_QUEUE_WAIT_TIMEOUT` plus `HYDRATE_TIMEOUT` against your caller's timeout, see
  [Picking the timeouts](#picking-the-timeouts).

## Render workers

The generated server renders in **worker threads**, by default two (`HYDRATE_CONCURRENCY`). Each
worker loads the hydrate app once and renders one page at a time; requests beyond that are queued.
The main thread only receives requests, queues them and answers `/healthz` and `/metrics`, so those
stay responsive while every worker is busy with a CPU bound render. Before, a running render
blocked the one thread that also had to answer the healthcheck, and an orchestrator that restarts
unhealthy containers killed busy containers in the middle of a traffic spike.

Workers use one CPU core each, so more workers only render more pages per second if the container
gets more cores. They do not make a single render cheaper; see [Render cost](#render-cost) for that.

Memory is the price. Stencil's `renderToString` re-evaluates the entire hydrate bundle on every
call, so each running render holds a full copy of your app plus its parsed document, and every
worker additionally needs its own JavaScript heap with the hydrate app loaded. Roughly:

```
peak memory ~= main thread + workers x (worker baseline + bundle copy per render)
```

Each worker has its own heap limit (`HYDRATE_WORKER_MAX_HEAP_MB`, derived from the container's
memory limit unless set). A worker that runs out of it dies on its own: its request is answered
with `500` and the worker is replaced, instead of the whole container running out of memory.
Workers are also replaced after a render that ran into the timeout (see
[Renders that exceed the timeout](#renders-that-exceed-the-timeout)) and after
`HYDRATE_WORKER_MAX_RENDERS` renders, which frees anything a worker kept in memory. A worker is
started again only after the old one is gone, so there are never more copies of the app in memory
than workers. While it starts, its slot stays taken.

The server starts listening only once every worker has loaded the hydrate app, so give the
container's healthcheck a start period that covers that.

For a mid-sized shop frontend a bundle copy is easily 100 MB or more, which is why 30 parallel
requests could take a container from a few hundred megabytes to several gigabytes and end in
`JavaScript heap out of memory`.

Once memory is tight, a second effect takes over: renders slow down, overrun Stencil's `timeout`,
and `finalizeHydrate` closes their window while component promises are still pending. Before
Stencil 4.45.0, `resetWindow` set `win.fetch = null` among other things, so components that resumed
afterwards saw a `globalThis` that had been torn out from under them and unrelated components
started throwing. Limiting concurrency keeps renders fast enough that this state becomes rare;
Stencil 4.45.0 handles it when it still happens, see
[Renders that exceed the timeout](#renders-that-exceed-the-timeout).

### If you see 503 responses after upgrading

That is the load shedding working as intended: a request that cannot get a render slot within
`HYDRATE_QUEUE_WAIT_TIMEOUT` is answered with `503` and `Retry-After: 1` instead of being left to
time out on the caller. Make sure your caller falls back to the un-hydrated HTML in that case —
the client side runtime will hydrate it anyway, so the page is slower but intact.

If 503s are too frequent, first make renders cheaper, see [Render cost](#render-cost). Then raise
`HYDRATE_CONCURRENCY` if the container has a CPU core and the memory for another worker. Renders
that wait on backend requests leave their worker's core idle, so more workers than cores can still
pay off. Measure it:

```bash
node scripts/loadtest.mjs --url http://localhost:8080 --requests 300 --sequential
node scripts/loadtest.mjs --url http://localhost:8080 --requests 300 --concurrency 30
```

## Configuration

Every setting can be passed to `createServer` or set as an environment variable, in that order of
precedence. The generated `index.js` calls `createServer` with nothing but its worker script, so in
a container deployment the environment variables are the way in.

| Option               | Environment variable           | Default   | Meaning                                                     |
| -------------------- | ------------------------------ | --------- | ----------------------------------------------------------- |
| `maxConcurrency`     | `HYDRATE_CONCURRENCY`          | `2`       | Render workers, so renders running at the same time         |
| `maxQueue`           | `HYDRATE_MAX_QUEUE`            | `32`      | Requests allowed to wait for a slot, then `503`             |
| `queueWaitTimeout`   | `HYDRATE_QUEUE_WAIT_TIMEOUT`   | `1000`    | Milliseconds a request may wait for a slot, then `503`      |
| `hydrateTimeout`     | `HYDRATE_TIMEOUT`              | `3500`    | Milliseconds a single render may take (Stencil's `timeout`) |
| `requestTimeout`     | `HYDRATE_REQUEST_TIMEOUT`      | `5000`    | Milliseconds a client may take to send the whole request    |
| `headersTimeout`     | `HYDRATE_HEADERS_TIMEOUT`      | `5000`    | Milliseconds a client may take to send the headers          |
| `maxBodySize`        | `HYDRATE_MAX_BODY_SIZE`        | `2097152` | Largest accepted request body in bytes, then `413`          |
| `excludeComponents`  | `HYDRATE_EXCLUDE_COMPONENTS`   | `[]`      | Component tags not rendered on the server, comma separated  |
| `workerMaxRenders`   | `HYDRATE_WORKER_MAX_RENDERS`   | `500`     | Renders after which a worker is replaced, `0` for never     |
| `workerMaxHeapMb`    | `HYDRATE_WORKER_MAX_HEAP_MB`   | derived   | Heap limit per worker in MB, see below                      |
| `removeUnusedStyles` | `HYDRATE_REMOVE_UNUSED_STYLES` | `true`    | Strip CSS rules that match nothing, `false` saves CPU       |

Without `HYDRATE_WORKER_MAX_HEAP_MB` the heap limit per worker is derived from the container's
memory limit: 64 MB are kept back for the main thread, the rest is split between the workers, and
each worker's heap gets 75 % of its part, because a worker also needs memory outside its old
generation heap. Without a memory limit it is 512 MB. If that leaves a worker less than 192 MB, a
warning is logged at startup: the configured `HYDRATE_CONCURRENCY` most likely does not fit.

A request takes its place before its body is read, not only once it waits for a render slot. So at
most `HYDRATE_CONCURRENCY + HYDRATE_MAX_QUEUE` requests are uploading, waiting or rendering at the
same time, and buffered bodies stay below that many times `HYDRATE_MAX_BODY_SIZE`. Any further
request is answered with `503` before its body is read and counted as `too_many_requests`. A slow
upload holds its place for at most `HYDRATE_REQUEST_TIMEOUT`.

### Excluding components from server side rendering

Stencil renders every component it knows during `renderToString`, which gets expensive on pages with
hundreds of components. Tags listed in `excludeComponents` are passed to Stencil's
`excludeComponents` hydrate option: they stay plain, unrendered elements in the response and are
rendered by the client as usual. Good candidates are wrappers that only render a `<slot>` and
interactive widgets whose markup is not needed before the client takes over.

Set the list in `stencil.config.ts`, so it ships with the generated server:

```typescript
hydrateServerOutputTarget({
  dir: 'dist/hydrate-server',
  excludeComponents: ['my-wrapper', 'my-dropdown']
})
```

The generated `index.js` uses this list only as the default for `HYDRATE_EXCLUDE_COMPONENTS`, so a
deployment can still override it, for example `HYDRATE_EXCLUDE_COMPONENTS=my-wrapper,my-dropdown`.
Setting the variable to an empty value renders every component on the server again.

### Picking the timeouts

The server cannot know how long its caller waits. A render that is still running when the caller
gives up renders for nobody, and with a single render slot every request behind it waits as well.
So keep the queue wait plus the render budget below your caller's timeout:

```
HYDRATE_QUEUE_WAIT_TIMEOUT + HYDRATE_TIMEOUT < caller timeout
```

The defaults of 1000 + 3500 ms fit a caller timeout of 5 seconds with 500 ms left for the network
and for serialising the response. For a caller with a 10 second timeout, for example:

```
HYDRATE_QUEUE_WAIT_TIMEOUT=2000
HYDRATE_TIMEOUT=7500
```

`HYDRATE_REQUEST_TIMEOUT` and `HYDRATE_HEADERS_TIMEOUT` are unrelated to this. They map to Node's
`server.requestTimeout` and `server.headersTimeout`, which only limit how long a client may take to
_send_ the request and protect against slow or stalled uploads. They do not limit how long a render
takes. `HYDRATE_HEADERS_TIMEOUT` must not exceed `HYDRATE_REQUEST_TIMEOUT`; a larger value is
lowered to it with a warning at startup.

## Deployment recommendations

- **Memory limit and workers.** Measure the memory of one worker under load with
  `scripts/loadtest.mjs`, then pick `HYDRATE_CONCURRENCY` so that
  `main thread + HYDRATE_CONCURRENCY x memory per worker` stays clearly below the container's
  memory limit. The main thread needs well below 100 MB. If the startup warning about the heap
  limit per worker shows up, lower `HYDRATE_CONCURRENCY` or raise the limit.
- **CPU.** One worker uses at most one core. Give the container as many cores as workers, or more
  workers than cores only if renders spend a lot of time waiting on backends.
- **Heap limits.** Each worker's heap is limited by `HYDRATE_WORKER_MAX_HEAP_MB`, not by
  `--max-old-space-size`, which only applies to the main thread. Setting `NODE_OPTIONS` is no longer
  needed for the workers.
- **Healthcheck.** `/healthz` is answered by the main thread, which never renders, so a short
  timeout works, e.g. every 10 seconds with a 2 second timeout and 3 retries. The start period has
  to cover loading the hydrate app in every worker, a few seconds for a large bundle.

## Renders that exceed the timeout

When a render exceeds `HYDRATE_TIMEOUT`, Stencil closes its window while component promises may
still be pending. The worker that ran it is replaced afterwards, which frees whatever those
promises still hold, whatever the Stencil version. A render that never yields to the event loop,
for example a component stuck in a synchronous loop, never lets Stencil's timeout fire at all: such
a render is stopped by terminating its worker 1 s after `HYDRATE_TIMEOUT`. The second is for the
work that comes after Stencil's timeout, serializing the document and cutting out the fragment,
which takes up to about a second for a 2 MB document in a container limited to 1 CPU.

Within the worker, what happens to the abandoned promises until it is replaced depends on the
Stencil version your project builds its hydrate app with:

- **Before 4.45.0** they resume against the torn-down window, start throwing, and keep their copy
  of the app in memory until they settle or the worker is replaced.
- **From 4.45.0** ([stenciljs/core#6881](https://github.com/stenciljs/core/pull/6881)) Stencil
  aborts their in-flight `fetch()` calls and any `AbortController` they created, so they settle
  right away and release their memory. Only a promise that can neither be aborted nor ever
  settles still keeps its render alive.

**Use Stencil 4.45.0 or later** in the project that builds the hydrate app. The hydrate app and
mock-doc come from your project's Stencil version, not from this package, so upgrading this
package alone does not bring the fix.

Either way these renders are counted as `hydrate_renders_total{result="timeout"}` and
`hydrate_worker_restarts_total{reason="timeout"}`, so alert on them:

```
rate(hydrate_renders_total{result="timeout"}[5m]) > 0
```

## Endpoints

| Method | Path       | Purpose                     |
| ------ | ---------- | --------------------------- |
| `POST` | `/`        | Hydrate the posted document |
| `GET`  | `/healthz` | Liveness probe              |
| `GET`  | `/metrics` | Prometheus metrics          |

`/healthz` and `/metrics` never enter the render queue and are answered by the main thread, which
does not render, so they stay responsive while the server is saturated. `/healthz` deliberately does
not reflect saturation — a liveness probe that fails under load would get the container restarted in
the middle of a traffic spike, so it always answers `200 ok`.

A worker that fails to start three times in a row, for example because the hydrate app throws
while loading or does not finish loading within 30 seconds, ends the process with exit code 1, so
that Docker or Kubernetes restarts the container with its own backoff. Run the server with a restart
policy (`restart: unless-stopped` in Docker Compose; Kubernetes restarts by default).

## Metrics

`GET /metrics` serves the Prometheus text exposition format, with no additional dependencies.

| Metric                                    | Type      |
| ----------------------------------------- | --------- |
| `hydrate_renders_active`                  | gauge     |
| `hydrate_queue_depth`                     | gauge     |
| `hydrate_renders_total{result}`           | counter   |
| `hydrate_requests_rejected_total{reason}` | counter   |
| `hydrate_render_duration_seconds`         | histogram |
| `hydrate_queue_wait_seconds`              | histogram |
| `hydrate_workers{state}`                  | gauge     |
| `hydrate_worker_restarts_total{reason}`   | counter   |
| `nodejs_heap_size_used_bytes`             | gauge     |
| `nodejs_heap_size_total_bytes`            | gauge     |
| `nodejs_gc_duration_seconds`              | histogram |

`result` is one of `ok`, `hydration_error`, `timeout`, `error`. `reason` is one of `queue_full`,
`queue_timeout`, `too_many_requests`, `body_too_large`, `bad_request`, `client_disconnected`.
`state` is one of `starting`, `idle`, `busy`, and a worker restart `reason` one of
`timeout`, `max_renders`, `crash` (died during or between renders, e.g. out of its heap limit) or
`startup_failure`. The request URL is deliberately not a label — it would create one time series
per page.

Example scrape configuration:

```yaml
scrape_configs:
  - job_name: hydrate-server
    scrape_interval: 15s
    static_configs:
      - targets: ['hydrate-server:8080']
```

The `nodejs_*` metrics describe the main thread only. Workers running out of memory show up as
restarts with reason `crash`, which is the metric to alert on:

```
increase(hydrate_worker_restarts_total{reason="crash"}[15m]) > 0
```

## Render cost

Workers spread renders over cores, but a page that costs less CPU to render helps on any number of
cores. `scripts/render-bench.mjs` measures the CPU time per render of single options against a
built hydrate app (the fixture in `test/fixture` by default). For the fixture page, a list of 200
components:

| Variant                                    | CPU per render | Response |
| ------------------------------------------ | -------------- | -------- |
| current defaults                           | 14.2 ms        | 174 KB   |
| `runtimeLogging: false`                    | 14.3 ms        | same     |
| `removeUnusedStyles: false`                | 13.3 ms (−7 %) | +2 KB    |
| `excludeComponents` for the list items     | 2.5 ms (−82 %) | 105 KB   |
| second parse of a fragment response (gone) | 9.4 ms         | same     |

- **Exclude components** the server does not need to render, see
  [Excluding components](#excluding-components-from-server-side-rendering). This is the lever that
  matters most.
- **Fragment responses** used to be re-parsed after rendering to cut out `<head>` and `<body>`, which
  added two thirds of a render's CPU time. They are now cut out of Stencil's serialized document
  directly, byte for byte the same. Pages with shadow DOM components are still re-parsed: that
  drops their declarative shadow DOM (`<template shadowrootmode>`) from fragment responses, as it
  always has.
- **`HYDRATE_REMOVE_UNUSED_STYLES=false`** skips matching every CSS rule against the rendered page.
  Worth it for large stylesheets, at the cost of larger responses, so it stays opt-in.
- `runtimeLogging` costs nothing measurable and keeps component console output in the diagnostics,
  so it stays on.

## Load test in Docker

`scripts/docker-loadtest.sh` builds the fixture app with this checkout into an image
(`test/Dockerfile`), runs it with `--cpus=2 --memory=500m` and `HYDRATE_CONCURRENCY=2`, and drives it
with [k6](https://k6.io) (`test/loadtest.k6.js`) at more parallel renders than it has workers while
polling `/healthz`. A third of the pages take about 340 ms of CPU each to render
(`fixture-heavy`), the kind of render that used to block `/healthz`. It fails unless `/healthz` never fails and answers within 500 ms at p99, no render
answer takes longer than 5 seconds, the container is neither OOM killed nor restarted and stays
healthy, and its peak memory stays below the limit. `--baseline` repeats the test against 2.0.0 for
comparison. Reports end up in `test/.loadtest/`.

```bash
scripts/docker-loadtest.sh --baseline
```

The fixture's bundle is small, so its memory numbers say little about a real app: measure your own
with `scripts/loadtest.mjs`.

## License

This package is licensed under the MIT license.
