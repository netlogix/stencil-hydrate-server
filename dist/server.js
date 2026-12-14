'use strict';

var http = require('http');
var os = require('os');
var perf_hooks = require('perf_hooks');
var worker_threads = require('worker_threads');
var mockDoc = require('@stencil/core/mock-doc');

function _interopNamespaceDefault(e) {
  var n = Object.create(null);
  if (e) {
    Object.keys(e).forEach(function (k) {
      if (k !== 'default') {
        var d = Object.getOwnPropertyDescriptor(e, k);
        Object.defineProperty(n, k, d.get ? d : {
          enumerable: true,
          get: function () { return e[k]; }
        });
      }
    });
  }
  n.default = e;
  return Object.freeze(n);
}

var http__namespace = /*#__PURE__*/_interopNamespaceDefault(http);

const DEFAULT_SERVER_OPTIONS = {
  maxConcurrency: 2,
  maxQueue: 32,
  queueWaitTimeout: 1e3,
  hydrateTimeout: 3500,
  requestTimeout: 5e3,
  headersTimeout: 5e3,
  maxBodySize: 2 * 1024 * 1024,
  excludeComponents: [],
  workerMaxRenders: 500,
  workerMaxHeapMb: 512,
  removeUnusedStyles: true
};
const MAIN_THREAD_RESERVE_MB = 64;
const WORKER_HEAP_SHARE = 0.75;
const MINIMUM_WORKER_HEAP_MB = 192;
const ENV_VARIABLE_NAMES = {
  maxConcurrency: "HYDRATE_CONCURRENCY",
  maxQueue: "HYDRATE_MAX_QUEUE",
  queueWaitTimeout: "HYDRATE_QUEUE_WAIT_TIMEOUT",
  hydrateTimeout: "HYDRATE_TIMEOUT",
  requestTimeout: "HYDRATE_REQUEST_TIMEOUT",
  headersTimeout: "HYDRATE_HEADERS_TIMEOUT",
  maxBodySize: "HYDRATE_MAX_BODY_SIZE",
  excludeComponents: "HYDRATE_EXCLUDE_COMPONENTS",
  workerMaxRenders: "HYDRATE_WORKER_MAX_RENDERS",
  workerMaxHeapMb: "HYDRATE_WORKER_MAX_HEAP_MB",
  removeUnusedStyles: "HYDRATE_REMOVE_UNUSED_STYLES"
};
const MINIMUM_VALUES = {
  maxConcurrency: 1,
  maxQueue: 0,
  queueWaitTimeout: 0,
  hydrateTimeout: 1,
  requestTimeout: 0,
  headersTimeout: 0,
  maxBodySize: 1,
  workerMaxRenders: 0,
  workerMaxHeapMb: 16
};
const OPTION_NAMES = Object.keys(MINIMUM_VALUES);
const isUsable = (value, minimum) => typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= minimum;
const resolveServerOptions = (options = {}, env = process.env, memoryLimit) => {
  const warnings = [];
  const resolved = { ...DEFAULT_SERVER_OPTIONS };
  const heapLimitGiven = isUsable(options.workerMaxHeapMb, MINIMUM_VALUES.workerMaxHeapMb) || options.workerMaxHeapMb === void 0 && isUsable(Number(env[ENV_VARIABLE_NAMES.workerMaxHeapMb] || NaN), MINIMUM_VALUES.workerMaxHeapMb);
  for (const name of OPTION_NAMES) {
    const minimum = MINIMUM_VALUES[name];
    const envName = ENV_VARIABLE_NAMES[name];
    const given = options[name];
    if (given !== void 0) {
      if (isUsable(given, minimum)) {
        resolved[name] = given;
        continue;
      }
      warnings.push(
        `option "${name}" must be an integer >= ${minimum}, got ${JSON.stringify(given)}; using ${resolved[name]}`
      );
      continue;
    }
    const fromEnv = env[envName];
    if (fromEnv === void 0 || fromEnv.trim() === "") {
      continue;
    }
    const parsed = Number(fromEnv);
    if (isUsable(parsed, minimum)) {
      resolved[name] = parsed;
      continue;
    }
    warnings.push(
      `${envName} must be an integer >= ${minimum}, got ${JSON.stringify(fromEnv)}; using ${resolved[name]}`
    );
  }
  const excludeComponents = options.excludeComponents;
  const excludeComponentsFromEnv = env[ENV_VARIABLE_NAMES.excludeComponents];
  if (excludeComponents !== void 0) {
    if (Array.isArray(excludeComponents) && excludeComponents.every((tag) => typeof tag === "string")) {
      resolved.excludeComponents = [...excludeComponents];
    } else {
      warnings.push(
        `option "excludeComponents" must be an array of strings, got ${JSON.stringify(excludeComponents)}; using []`
      );
    }
  } else if (excludeComponentsFromEnv !== void 0) {
    resolved.excludeComponents = excludeComponentsFromEnv.split(",").map((tag) => tag.trim()).filter((tag) => tag !== "");
  }
  const removeUnusedStyles = options.removeUnusedStyles;
  const removeUnusedStylesFromEnv = (env[ENV_VARIABLE_NAMES.removeUnusedStyles] ?? "").trim().toLowerCase();
  if (removeUnusedStyles !== void 0) {
    if (typeof removeUnusedStyles === "boolean") {
      resolved.removeUnusedStyles = removeUnusedStyles;
    } else {
      warnings.push(
        `option "removeUnusedStyles" must be a boolean, got ${JSON.stringify(removeUnusedStyles)}; using true`
      );
    }
  } else if (removeUnusedStylesFromEnv !== "") {
    if (["false", "0", "true", "1"].includes(removeUnusedStylesFromEnv)) {
      resolved.removeUnusedStyles = removeUnusedStylesFromEnv === "true" || removeUnusedStylesFromEnv === "1";
    } else {
      warnings.push(
        `${ENV_VARIABLE_NAMES.removeUnusedStyles} must be true, false, 1 or 0, got ${JSON.stringify(removeUnusedStylesFromEnv)}; using true`
      );
    }
  }
  if (!heapLimitGiven && memoryLimit !== void 0) {
    resolved.workerMaxHeapMb = deriveWorkerMaxHeapMb(memoryLimit, resolved.maxConcurrency);
  }
  if (resolved.workerMaxHeapMb < MINIMUM_WORKER_HEAP_MB) {
    warnings.push(
      `the heap limit per worker is only ${resolved.workerMaxHeapMb}MB` + (memoryLimit !== void 0 ? ` with a memory limit of ${Math.floor(memoryLimit / MB)}MB` : "") + `; lower ${ENV_VARIABLE_NAMES.maxConcurrency} or raise the memory limit`
    );
  }
  warnings.push(...validateServerOptions(resolved));
  return { options: resolved, warnings };
};
const MB = 1024 * 1024;
const detectMemoryLimit = () => {
  const limit = process.constrainedMemory?.();
  return typeof limit === "number" && limit > 0 && limit < os.totalmem() ? limit : void 0;
};
const deriveWorkerMaxHeapMb = (memoryLimit, workers) => Math.max(
  MINIMUM_VALUES.workerMaxHeapMb,
  Math.floor((memoryLimit / MB - MAIN_THREAD_RESERVE_MB) / workers * WORKER_HEAP_SHARE)
);
const validateServerOptions = (options) => {
  const warnings = [];
  if (options.requestTimeout > 0 && options.headersTimeout > options.requestTimeout) {
    warnings.push(
      `headersTimeout (${options.headersTimeout}ms) must not exceed requestTimeout (${options.requestTimeout}ms); using ${options.requestTimeout}ms. Lower ${ENV_VARIABLE_NAMES.headersTimeout} or raise ${ENV_VARIABLE_NAMES.requestTimeout}.`
    );
    options.headersTimeout = options.requestTimeout;
  }
  return warnings;
};

var __defProp$1 = Object.defineProperty;
var __defNormalProp$1 = (obj, key, value) => key in obj ? __defProp$1(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __publicField$1 = (obj, key, value) => __defNormalProp$1(obj, key + "" , value);
class QueueRejectedError extends Error {
  constructor(reason) {
    super(`render slot not acquired: ${reason}`);
    __publicField$1(this, "reason");
    this.name = "QueueRejectedError";
    this.reason = reason;
  }
}
const createSemaphore = ({ maxConcurrency, maxQueue, queueWaitTimeout }) => {
  let active = 0;
  const waiting = [];
  const createSlot = (waitMs) => {
    let released = false;
    return {
      waitMs,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        active--;
        dispatch();
      }
    };
  };
  const dispatch = () => {
    while (active < maxConcurrency && waiting.length > 0) {
      const waiter = waiting.shift();
      if (waiter) {
        waiter.grant();
      }
    }
  };
  const acquire = (signal) => {
    if (signal?.aborted) {
      return Promise.reject(new QueueRejectedError("aborted"));
    }
    if (active < maxConcurrency) {
      active++;
      return Promise.resolve(createSlot(0));
    }
    if (waiting.length >= maxQueue) {
      return Promise.reject(new QueueRejectedError("queue_full"));
    }
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
      let settled = false;
      const remove = () => {
        const index = waiting.indexOf(waiter);
        if (index >= 0) {
          waiting.splice(index, 1);
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const fail = (reason) => {
        if (settled) {
          return;
        }
        settled = true;
        remove();
        cleanup();
        reject(new QueueRejectedError(reason));
      };
      const onAbort = () => fail("aborted");
      const timer = setTimeout(() => fail("queue_timeout"), queueWaitTimeout);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      const waiter = {
        grant: () => {
          if (settled) {
            return;
          }
          const waitMs = Date.now() - startedAt;
          if (waitMs >= queueWaitTimeout) {
            fail("queue_timeout");
            return;
          }
          settled = true;
          cleanup();
          active++;
          resolve(createSlot(waitMs));
        }
      };
      waiting.push(waiter);
    });
  };
  return {
    acquire,
    get active() {
      return active;
    },
    get queued() {
      return waiting.length;
    }
  };
};

var __defProp = Object.defineProperty;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __publicField = (obj, key, value) => __defNormalProp(obj, key + "" , value);
const WORKER_STATES = ["starting", "idle", "busy"];
const RESTART_REASONS = ["timeout", "max_renders", "crash", "startup_failure"];
const MAX_STARTUP_FAILURES = 3;
const STARTUP_TIMEOUT_MS = 3e4;
class WorkerRenderError extends Error {
  constructor(reason, message) {
    super(message);
    __publicField(this, "reason", reason);
    this.name = "WorkerRenderError";
  }
}
const createWorkerPool = (options) => {
  const { workerScript, size, maxRenders, maxHeapMb, hardTimeout, config, onRestart, onGiveUp } = options;
  const startupTimeout = options.startupTimeout ?? STARTUP_TIMEOUT_MS;
  const slots = Array.from({ length: size }, () => ({
    state: "starting",
    renders: 0,
    startupFailures: 0,
    recycling: false
  }));
  let closed = false;
  let nextId = 1;
  let resolveReady = () => void 0;
  const ready = new Promise((resolve) => resolveReady = resolve);
  const checkReady = () => {
    if (slots.every((slot) => slot.state === "idle")) {
      resolveReady();
    }
  };
  const becomeIdle = (slot) => {
    slot.state = "idle";
    const onIdle = slot.onIdle;
    slot.onIdle = void 0;
    onIdle?.();
  };
  const spawn = (slot) => {
    if (closed) {
      return;
    }
    slot.state = "starting";
    slot.renders = 0;
    const worker = new worker_threads.Worker(workerScript, {
      workerData: { config },
      resourceLimits: { maxOldGenerationSizeMb: maxHeapMb }
    });
    slot.worker = worker;
    let dead = false;
    const startupTimer = setTimeout(() => void worker.terminate(), startupTimeout);
    worker.on("message", (message) => {
      if (message.type === "ready") {
        clearTimeout(startupTimer);
        slot.startupFailures = 0;
        becomeIdle(slot);
        checkReady();
        return;
      }
      if (slot.job?.id === message.id) {
        finish(slot, message);
      }
    });
    const onDeath = (error) => {
      if (dead) {
        return;
      }
      dead = true;
      clearTimeout(startupTimer);
      slot.worker = void 0;
      handleDeath(slot, error);
    };
    worker.on("error", onDeath);
    worker.on("exit", () => onDeath());
  };
  const handleDeath = (slot, error) => {
    const job = slot.job;
    slot.job = void 0;
    if (job) {
      clearTimeout(job.timer);
      job.reject(new WorkerRenderError(closed ? "unavailable" : "crash", error?.message ?? "worker exited"));
    }
    if (closed) {
      return;
    }
    if (slot.recycling) {
      slot.recycling = false;
      spawn(slot);
      return;
    }
    if (slot.state === "starting") {
      slot.startupFailures++;
      onRestart?.("startup_failure", error?.message);
      if (slot.startupFailures >= MAX_STARTUP_FAILURES) {
        onGiveUp(
          new Error(
            `render worker failed to start ${MAX_STARTUP_FAILURES} times in a row: ${error?.message ?? "worker exited"}`
          )
        );
        return;
      }
    } else {
      onRestart?.("crash", error?.message);
    }
    spawn(slot);
  };
  const recycle = (slot, reason) => {
    onRestart?.(reason);
    slot.recycling = true;
    slot.state = "starting";
    void slot.worker?.terminate();
  };
  const finish = (slot, message) => {
    const job = slot.job;
    if (!job) {
      return;
    }
    clearTimeout(job.timer);
    slot.job = void 0;
    slot.renders++;
    if (message.type === "failed") {
      job.reject(new Error(message.error));
    } else {
      job.resolve(message.outcome);
    }
    if (message.type === "done" && message.outcome.result === "timeout") {
      recycle(slot, "timeout");
    } else if (maxRenders > 0 && slot.renders >= maxRenders) {
      recycle(slot, "max_renders");
    } else {
      becomeIdle(slot);
    }
  };
  const run = (job, onIdle) => {
    const slot = slots.find((candidate) => candidate.state === "idle");
    if (closed || !slot?.worker) {
      onIdle();
      return Promise.reject(new WorkerRenderError("unavailable", "no render worker available"));
    }
    const worker = slot.worker;
    const id = nextId++;
    slot.state = "busy";
    slot.onIdle = onIdle;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (slot.job?.id !== id) {
          return;
        }
        slot.job = void 0;
        reject(new WorkerRenderError("timeout", `render exceeded ${hardTimeout}ms`));
        recycle(slot, "timeout");
      }, hardTimeout);
      slot.job = { id, resolve, reject, timer };
      worker.postMessage({ id, job });
    });
  };
  slots.forEach(spawn);
  return {
    ready,
    run,
    states: () => {
      const counts = Object.fromEntries(WORKER_STATES.map((state) => [state, 0]));
      for (const slot of slots) {
        counts[slot.state]++;
      }
      return counts;
    },
    close: async () => {
      closed = true;
      resolveReady();
      await Promise.all(slots.map((slot) => slot.worker?.terminate()));
    }
  };
};

const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";
const RENDER_RESULTS = ["ok", "hydration_error", "timeout", "error"];
const REJECTION_REASONS = [
  "queue_full",
  "queue_timeout",
  "too_many_requests",
  "body_too_large",
  "bad_request",
  "client_disconnected"
];
const RENDER_DURATION_BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 2.5, 3, 3.5, 5, 10];
const QUEUE_WAIT_BUCKETS = [1e-3, 5e-3, 0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 2, 5];
const GC_DURATION_BUCKETS = [5e-4, 1e-3, 5e-3, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1];
const escapeLabelValue = (value) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const createCounter = (name, help, labelName, labelValues) => {
  const values = new Map(labelValues.map((labelValue) => [labelValue, 0]));
  return {
    increment: (labelValue) => {
      values.set(labelValue, (values.get(labelValue) ?? 0) + 1);
    },
    collect: () => {
      const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} counter`];
      for (const [labelValue, value] of values) {
        lines.push(`${name}{${labelName}="${escapeLabelValue(labelValue)}"} ${value}`);
      }
      return lines;
    }
  };
};
const createLabelledGauge = (name, help, labelName, read) => ({
  collect: () => [
    `# HELP ${name} ${help}`,
    `# TYPE ${name} gauge`,
    ...Object.entries(read()).map(
      ([labelValue, value]) => `${name}{${labelName}="${escapeLabelValue(labelValue)}"} ${value}`
    )
  ]
});
const createGauge = (name, help, read) => ({
  collect: () => [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${read()}`]
});
const createHistogram = (name, help, bounds) => {
  const counts = bounds.map(() => 0);
  let sum = 0;
  let count = 0;
  return {
    observe: (value) => {
      count++;
      sum += value;
      bounds.forEach((bound, index) => {
        if (value <= bound) {
          counts[index] = (counts[index] ?? 0) + 1;
        }
      });
    },
    collect: () => {
      const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} histogram`];
      bounds.forEach((bound, index) => {
        lines.push(`${name}_bucket{le="${bound}"} ${counts[index] ?? 0}`);
      });
      lines.push(`${name}_bucket{le="+Inf"} ${count}`);
      lines.push(`${name}_sum ${sum}`);
      lines.push(`${name}_count ${count}`);
      return lines;
    }
  };
};
const createMetrics = ({ activeRenders, queueDepth, workerStates }) => {
  const renders = createCounter(
    "hydrate_renders_total",
    "Total number of finished renders by outcome.",
    "result",
    RENDER_RESULTS
  );
  const rejected = createCounter(
    "hydrate_requests_rejected_total",
    "Total number of requests rejected before rendering.",
    "reason",
    REJECTION_REASONS
  );
  const workerRestarts = createCounter(
    "hydrate_worker_restarts_total",
    "Total number of render workers replaced, by reason.",
    "reason",
    RESTART_REASONS
  );
  const renderDuration = createHistogram(
    "hydrate_render_duration_seconds",
    "Time from handing a render to a worker until its outcome arrived.",
    RENDER_DURATION_BUCKETS
  );
  const queueWait = createHistogram(
    "hydrate_queue_wait_seconds",
    "Time spent waiting for a render slot.",
    QUEUE_WAIT_BUCKETS
  );
  const gcDuration = createHistogram(
    "nodejs_gc_duration_seconds",
    "Garbage collection pause durations.",
    GC_DURATION_BUCKETS
  );
  const collectables = [
    createGauge(
      "hydrate_renders_active",
      "Render slots currently held: renders in progress and slots waiting for a replacement worker.",
      activeRenders
    ),
    createGauge("hydrate_queue_depth", "Requests currently waiting for a render slot.", queueDepth),
    createLabelledGauge("hydrate_workers", "Render workers by state.", "state", () => {
      const states = workerStates();
      return Object.fromEntries(WORKER_STATES.map((state) => [state, states[state] ?? 0]));
    }),
    renders,
    rejected,
    workerRestarts,
    renderDuration,
    queueWait,
    createGauge(
      "nodejs_heap_size_used_bytes",
      "Used heap size of the main thread in bytes.",
      () => process.memoryUsage().heapUsed
    ),
    createGauge(
      "nodejs_heap_size_total_bytes",
      "Total heap size of the main thread in bytes.",
      () => process.memoryUsage().heapTotal
    ),
    gcDuration
  ];
  let observer;
  try {
    observer = new perf_hooks.PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        gcDuration.observe(entry.duration / 1e3);
      }
    });
    observer.observe({ entryTypes: ["gc"] });
  } catch {
    observer = void 0;
  }
  return {
    countRender: (result) => renders.increment(result),
    countRejected: (reason) => rejected.increment(reason),
    observeQueueWait: (seconds) => queueWait.observe(seconds),
    observeRenderDuration: (seconds) => renderDuration.observe(seconds),
    countWorkerRestart: (reason) => workerRestarts.increment(reason),
    render: () => `${collectables.flatMap((collectable) => collectable.collect()).join("\n")}
`,
    close: () => {
      observer?.disconnect();
      observer = void 0;
    }
  };
};

const renderPage = async (renderToString, job, config) => {
  const { body, url, labels, settings } = job;
  const convertedBody = convertHtmlSpecialitiesToComments(body);
  const startedAt = Date.now();
  const results = await renderToString(convertedBody, {
    prettyHtml: false,
    url,
    runtimeLogging: true,
    timeout: config.hydrateTimeout,
    excludeComponents: config.excludeComponents,
    removeUnusedStyles: config.removeUnusedStyles,
    beforeHydrate: (document) => {
      document.body.setAttribute("data-nlx-ssr-labels", JSON.stringify(labels));
      document.body.setAttribute("data-nlx-ssr-settings", JSON.stringify(settings));
    },
    afterHydrate: (document) => {
      document.body.removeAttribute("data-nlx-ssr-labels");
      document.body.removeAttribute("data-nlx-ssr-settings");
    }
  });
  const renderMs = Date.now() - startedAt;
  const outcome = {
    result: "ok",
    buildId: results?.buildId,
    httpStatus: results?.httpStatus,
    diagnostics: results?.diagnostics,
    renderMs
  };
  const exceededTimeout = hasExceededTimeout(results);
  if (exceededTimeout || results.httpStatus !== 200) {
    outcome.result = exceededTimeout || renderMs >= config.hydrateTimeout ? "timeout" : "hydration_error";
    return outcome;
  }
  outcome.html = convertCommentsToHtmlSpecialities(
    isCompleteHtmlDocument(convertedBody) ? results.html ?? "" : extractFragments(results.html ?? "", !hasMetaCharsetTag(convertedBody))
  );
  return outcome;
};
const hasExceededTimeout = (results) => results.diagnostics?.some((diagnostic) => diagnostic.messageText?.startsWith("Hydrate exceeded timeout")) ?? false;
const esiIncludeRegex = /<esi:include\s+src="([^"]*)"\s*\/?>/g;
const nbspRegex = /&nbsp;/g;
const esiIncludeCommentRegex = /<!-- ESI include: "([^"]*)" -->/g;
const nbspCommentRegex = /<!-- nlx-ssr-nbsp -->/g;
const convertHtmlSpecialitiesToComments = (html) => {
  return html.replace(esiIncludeRegex, '<!-- ESI include: "$1" -->').replace(nbspRegex, "<!-- nlx-ssr-nbsp -->");
};
const convertCommentsToHtmlSpecialities = (html) => {
  return html.replace(esiIncludeCommentRegex, '<esi:include src="$1" />').replace(nbspCommentRegex, "&nbsp;");
};
const isCompleteHtmlDocument = (html) => {
  return /<html\b[^>]*>/i.test(html) && /<head\b[^>]*>/i.test(html) && /<body\b[^>]*>/i.test(html);
};
const metaCharsetRegex = /<meta\s[^>]*charset\s*=\s*["']?[^"'\s/>]+["']?[^>]*>/i;
const hasMetaCharsetTag = (html) => {
  return metaCharsetRegex.test(html);
};
const extractFragments = (html, removeMetaCharsetTag) => {
  const headStart = html.indexOf("<head");
  const headOpenEnd = html.indexOf(">", headStart) + 1;
  const headClose = html.indexOf("</head><body", headOpenEnd);
  const bodyOpenEnd = html.indexOf(">", headClose + "</head><body".length) + 1;
  const bodyClose = html.lastIndexOf("</body>");
  if (headStart < 0 || headOpenEnd <= 0 || headClose < 0 || bodyOpenEnd <= 0 || bodyClose < bodyOpenEnd || html.includes("shadowrootmode")) {
    return extractFragmentsByParsing(html, removeMetaCharsetTag);
  }
  let head = html.slice(headOpenEnd, headClose);
  if (removeMetaCharsetTag) {
    head = head.replace('<meta charset="utf-8">', "");
  }
  return head + html.slice(bodyOpenEnd, bodyClose);
};
const extractFragmentsByParsing = (html, removeMetaCharsetTag) => {
  const document = mockDoc.parseHtmlToDocument(html);
  const headElement = document.querySelector("head");
  if (removeMetaCharsetTag && headElement) {
    const metaCharset = headElement.querySelector('meta[charset="utf-8"]');
    if (metaCharset) {
      metaCharset.remove();
    }
  }
  const head = headElement ? headElement.toString() : "";
  const body = document.querySelector("body") ? document.querySelector("body").toString() : "";
  return head + body;
};

const runWorker = (renderToString) => {
  if (worker_threads.parentPort === null) {
    throw new Error("runWorker must be called inside a worker thread");
  }
  const port = worker_threads.parentPort;
  const { config } = worker_threads.workerData;
  port.on("message", async ({ id, job }) => {
    let message;
    try {
      message = { type: "done", id, outcome: await renderPage(renderToString, job, config) };
    } catch (error) {
      message = { type: "failed", id, error: error instanceof Error ? error.message : String(error) };
    }
    port.postMessage(message);
  });
  port.postMessage({ type: "ready" });
};

const HARD_TIMEOUT_GRACE_MS = 1e3;
const logfmt = function(data, prefix = "") {
  const line = [];
  for (const key in data) {
    const outputKey = prefix ? `${prefix}.${key}` : key;
    let value = data[key];
    if (typeof value === "object" || Array.isArray(value)) {
      line.push(logfmt(value, outputKey));
      continue;
    }
    const isNull = value === null || value === void 0;
    value = isNull ? "" : String(value);
    const needsEscaping = value.includes('"') || value.includes("\\") || value.includes("\n");
    const needsQuoting = needsEscaping || value.includes(" ") || value.includes("=");
    if (needsEscaping) {
      value = value.replace(/["\\]/g, "\\$&");
      value = value.replace(/\n/g, "\\n");
    }
    if (needsQuoting) {
      value = '"' + value + '"';
    }
    if (value === "" && !isNull) {
      value = '""';
    }
    line.push(outputKey + "=" + value);
  }
  return line.join(" ");
};
const readBody = async (request, maxBodySize) => {
  const announcedLength = Number(request.headers["content-length"]);
  if (Number.isFinite(announcedLength) && announcedLength > maxBodySize) {
    return null;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodySize) {
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};
const parsePayload = (rawBody) => {
  let payload;
  try {
    payload = JSON.parse(rawBody.toString());
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null || typeof payload.body !== "string") {
    return null;
  }
  return payload;
};
const createServer = async ({
  workerScript,
  workerStartupTimeout,
  ...serverOptions
}) => {
  const { options, warnings } = resolveServerOptions(serverOptions, process.env, detectMemoryLimit());
  for (const warning of warnings) {
    console.log(logfmt({ time: (/* @__PURE__ */ new Date()).toJSON(), level: "warn", message: warning }));
  }
  const semaphore = createSemaphore(options);
  let started = false;
  let failStartup = () => void 0;
  const startupFailed = new Promise((_, reject) => failStartup = reject);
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
      metrics.countWorkerRestart(reason);
      console.log(
        logfmt({
          time: (/* @__PURE__ */ new Date()).toJSON(),
          level: reason === "crash" || reason === "startup_failure" ? "error" : "info",
          message: "Replacing render worker",
          reason,
          error
        })
      );
    },
    onGiveUp: (error) => {
      console.log(logfmt({ time: (/* @__PURE__ */ new Date()).toJSON(), level: "error", message: "Giving up", error: error.message }));
      if (started) {
        server.emit("error", error);
      } else {
        failStartup(error);
      }
    }
  });
  const maxAdmitted = options.maxConcurrency + options.maxQueue;
  let admitted = 0;
  const metrics = createMetrics({
    activeRenders: () => semaphore.active,
    queueDepth: () => semaphore.queued,
    workerStates: () => pool.states()
  });
  const server = http__namespace.createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/healthz") {
      response.statusCode = 200;
      response.write("ok");
      response.end();
      return;
    }
    if (request.method === "GET" && request.url === "/metrics") {
      response.writeHead(200, { "Content-Type": METRICS_CONTENT_TYPE });
      response.write(metrics.render());
      response.end();
      return;
    }
    if (request.method !== "POST") {
      console.log(
        logfmt({
          time: (/* @__PURE__ */ new Date()).toJSON(),
          status: 405,
          method: request.method,
          url: request.url
        })
      );
      response.statusCode = 405;
      response.end();
      return;
    }
    if (admitted >= maxAdmitted) {
      metrics.countRejected("too_many_requests");
      console.log(
        logfmt({
          time: (/* @__PURE__ */ new Date()).toJSON(),
          status: 503,
          statusMessage: "Hydrate server busy",
          reason: "too_many_requests",
          admitted,
          active: semaphore.active,
          queued: semaphore.queued
        })
      );
      response.setHeader("Connection", "close");
      response.writeHead(503, { "Retry-After": "1" });
      response.end();
      return;
    }
    admitted++;
    const abortController = new AbortController();
    response.on("close", () => {
      if (!response.writableFinished) {
        abortController.abort();
      }
    });
    let outcome;
    let renderAttempted = false;
    try {
      const rawBody = await readBody(request, options.maxBodySize);
      if (rawBody === null) {
        metrics.countRejected("body_too_large");
        console.log(
          logfmt({
            time: (/* @__PURE__ */ new Date()).toJSON(),
            status: 413,
            statusMessage: "Request body too large",
            method: request.method,
            url: request.url,
            maxBodySize: options.maxBodySize
          })
        );
        response.setHeader("Connection", "close");
        response.writeHead(413);
        response.end();
        return;
      }
      const payload = parsePayload(rawBody);
      if (payload === null) {
        metrics.countRejected("bad_request");
        console.log(
          logfmt({
            time: (/* @__PURE__ */ new Date()).toJSON(),
            status: 400,
            statusMessage: 'Request body must be JSON with a string "body"',
            method: request.method,
            url: request.url
          })
        );
        response.writeHead(400);
        response.end();
        return;
      }
      const { body, url, labels, settings } = payload;
      let slot;
      try {
        slot = await semaphore.acquire(abortController.signal);
      } catch (error) {
        if (!(error instanceof QueueRejectedError)) {
          throw error;
        }
        if (error.reason === "aborted") {
          metrics.countRejected("client_disconnected");
          console.log(
            logfmt({
              time: (/* @__PURE__ */ new Date()).toJSON(),
              status: 499,
              statusMessage: "Client disconnected while queued",
              url
            })
          );
          response.destroy();
          return;
        }
        metrics.countRejected(error.reason);
        console.log(
          logfmt({
            time: (/* @__PURE__ */ new Date()).toJSON(),
            status: 503,
            statusMessage: "Hydrate server busy",
            reason: error.reason,
            url,
            active: semaphore.active,
            queued: semaphore.queued
          })
        );
        response.writeHead(503, { "Retry-After": "1" });
        response.end();
        return;
      }
      if (abortController.signal.aborted) {
        slot.release();
        metrics.countRejected("client_disconnected");
        console.log(
          logfmt({
            time: (/* @__PURE__ */ new Date()).toJSON(),
            status: 499,
            statusMessage: "Client disconnected before rendering",
            url
          })
        );
        response.destroy();
        return;
      }
      metrics.observeQueueWait(slot.waitMs / 1e3);
      let renderOutcome;
      const renderStartedAt = Date.now();
      let renderMs = 0;
      try {
        renderAttempted = true;
        renderOutcome = await pool.run({ body, url, labels, settings }, () => slot.release());
      } catch (error) {
        renderMs = Date.now() - renderStartedAt;
        metrics.observeRenderDuration(renderMs / 1e3);
        if (!(error instanceof WorkerRenderError) || error.reason !== "timeout") {
          throw error;
        }
        outcome = "timeout";
        console.log(
          logfmt({
            time: (/* @__PURE__ */ new Date()).toJSON(),
            status: 500,
            statusMessage: "Hydration timeout",
            method: request.method,
            url,
            queueWaitMs: slot.waitMs,
            renderMs,
            error: error.message
          })
        );
        response.statusCode = 500;
        response.statusMessage = "Hydration timeout";
        response.end();
        return;
      }
      renderMs = Date.now() - renderStartedAt;
      metrics.observeRenderDuration(renderMs / 1e3);
      console.log(
        logfmt({
          time: (/* @__PURE__ */ new Date()).toJSON(),
          buildId: renderOutcome.buildId,
          url,
          status: renderOutcome.httpStatus,
          queueWaitMs: slot.waitMs,
          renderMs,
          diagnostics: renderOutcome.diagnostics
        })
      );
      if (renderOutcome.result !== "ok") {
        outcome = renderOutcome.result;
        const statusMessage = outcome === "timeout" ? "Hydration timeout" : "Hydration error";
        console.log(
          logfmt({
            time: (/* @__PURE__ */ new Date()).toJSON(),
            status: 500,
            statusMessage,
            method: request.method,
            url: request.url
          })
        );
        response.statusCode = 500;
        response.statusMessage = statusMessage;
        response.end();
        return;
      }
      outcome = "ok";
      response.writeHead(200, { "Content-Type": "text/html" });
      response.write(renderOutcome.html ?? "");
      response.end();
    } catch (error) {
      if (!renderAttempted && abortController.signal.aborted) {
        metrics.countRejected("client_disconnected");
        console.log(
          logfmt({
            time: (/* @__PURE__ */ new Date()).toJSON(),
            status: 499,
            statusMessage: "Client disconnected while sending the request",
            method: request.method,
            url: request.url
          })
        );
        response.destroy();
        return;
      }
      if (renderAttempted) {
        outcome = "error";
      }
      console.log(
        logfmt({
          time: (/* @__PURE__ */ new Date()).toJSON(),
          status: 500,
          error: error instanceof Error ? error.message : String(error)
        })
      );
      response.statusCode = 500;
      response.end();
    } finally {
      admitted--;
      if (outcome !== void 0) {
        metrics.countRender(outcome);
      }
    }
  });
  server.requestTimeout = options.requestTimeout;
  server.headersTimeout = options.headersTimeout;
  server.on("close", () => {
    metrics.close();
    void pool.close();
  });
  try {
    await Promise.race([pool.ready, startupFailed]);
  } catch (error) {
    metrics.close();
    await pool.close();
    throw error;
  }
  started = true;
  return server;
};

exports.HARD_TIMEOUT_GRACE_MS = HARD_TIMEOUT_GRACE_MS;
exports.createServer = createServer;
exports.runWorker = runWorker;
