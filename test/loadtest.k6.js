/**
 * Overload test for the hydrate server, run by scripts/docker-loadtest.sh in grafana/k6.
 *
 * Two scenarios at once: `render` sends more parallel renders than the server has workers, so it
 * has to reject some with 503, and `healthz` polls the liveness probe the way Docker does. The
 * thresholds are the pass criteria: the probe never fails or stalls, and no render answer takes
 * longer than queue wait plus hydrate timeout.
 */
import http from 'k6/http'
import {check, fail} from 'k6'
import {Counter} from 'k6/metrics'

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080'
const DURATION = __ENV.DURATION || '60s'
const VUS = Number(__ENV.VUS || 20)

const renderOk = new Counter('render_ok')
const renderRejected = new Counter('render_rejected')
const renderFailed = new Counter('render_failed')

const PAGES = [
  // weight, body, marker the hydrated response must contain
  // about 340 ms of CPU per render, the kind of page that blocked the event loop before workers
  [30, '<fixture-heavy work="10000000"></fixture-heavy><fixture-list count="50"></fixture-list>', 'checksum 907196'],
  [45, '<fixture-list count="200"></fixture-list><fixture-async delay="50"></fixture-async>', 'Item 199'],
  [15, '<fixture-list count="50"></fixture-list>', 'Item 49'],
  [8, '<fixture-async delay="200"></fixture-async>', 'loaded'],
  [2, '<fixture-hang></fixture-hang>', null]
]
const TOTAL_WEIGHT = PAGES.reduce((sum, [weight]) => sum + weight, 0)

const pickPage = () => {
  let roll = Math.random() * TOTAL_WEIGHT
  for (const page of PAGES) {
    roll -= page[0]
    if (roll < 0) return page
  }
  return PAGES[0]
}

const post = (body, tags) =>
  http.post(BASE_URL, JSON.stringify({body, url: '/fixture', labels: {}, settings: {}}), {
    headers: {'Content-Type': 'application/json'},
    timeout: '15s',
    tags,
    // a 503 under overload is the intended answer, not a failure
    responseCallback: http.expectedStatuses(200, 503)
  })

export const options = {
  scenarios: {
    render: {executor: 'constant-vus', vus: VUS, duration: DURATION, exec: 'render'},
    healthz: {
      executor: 'constant-arrival-rate',
      rate: 2,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 4,
      exec: 'healthz'
    }
  },
  thresholds: {
    'http_req_failed{scenario:healthz}': ['rate==0'],
    'http_req_duration{scenario:healthz}': ['p(99)<500'],
    'http_req_duration{scenario:render}': ['max<5000'],
    render_ok: ['count>0']
  },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max']
}

// Smoke check before the load: a run where every render fails would pass the thresholds above.
export function setup() {
  for (const [, body, marker] of PAGES) {
    if (marker === null) continue
    const response = post(body, {scenario: 'setup'})
    if (response.status !== 200 || !response.body.includes(marker)) {
      fail(`smoke check failed for ${body}: status ${response.status}`)
    }
  }
}

export function render() {
  const [, body, marker] = pickPage()
  const response = post(body, {page: marker === null ? 'hang' : 'page'})

  if (response.status === 200) {
    renderOk.add(1)
    check(response, {'hydrated markup': r => marker === null || r.body.includes(marker)})
  } else if (response.status === 503) {
    renderRejected.add(1)
  } else {
    renderFailed.add(1)
  }
}

export function healthz() {
  const response = http.get(`${BASE_URL}/healthz`, {timeout: '1s'})
  check(response, {'healthz 200': r => r.status === 200})
}

export function handleSummary(data) {
  return {'/out/summary.json': JSON.stringify(data, null, 2), stdout: textSummary(data)}
}

const metric = (data, name, stat) => data.metrics[name]?.values?.[stat] ?? 0

const textSummary = data => {
  const lines = [
    '',
    `renders ok ${metric(data, 'render_ok', 'count')}, rejected (503) ${metric(data, 'render_rejected', 'count')}, failed ${metric(data, 'render_failed', 'count')}`,
    `render duration p95 ${metric(data, 'http_req_duration{scenario:render}', 'p(95)').toFixed(0)}ms max ${metric(data, 'http_req_duration{scenario:render}', 'max').toFixed(0)}ms`,
    `healthz duration p99 ${metric(data, 'http_req_duration{scenario:healthz}', 'p(99)').toFixed(0)}ms max ${metric(data, 'http_req_duration{scenario:healthz}', 'max').toFixed(0)}ms, failed rate ${metric(data, 'http_req_failed{scenario:healthz}', 'rate')}`,
    'thresholds:'
  ]
  for (const [name, entry] of Object.entries(data.metrics)) {
    for (const [threshold, result] of Object.entries(entry.thresholds || {})) {
      lines.push(`  ${result.ok ? 'PASS' : 'FAIL'} ${name} ${threshold}`)
    }
  }
  return lines.join('\n') + '\n'
}
