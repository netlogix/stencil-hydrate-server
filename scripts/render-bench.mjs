#!/usr/bin/env node
/**
 * CPU cost per render of single render options, measured in-process against a built hydrate app.
 * Used to decide which levers are worth it; see "Render cost" in the README.
 *
 * Usage: node scripts/render-bench.mjs [path/to/hydrate/index.js] [renders per variant]
 * Defaults to the fixture app (build it with `cd test/fixture && npx stencil build`).
 */
import {createRequire} from 'node:module'
import {resolve} from 'node:path'

const require = createRequire(import.meta.url)
const hydratePath = resolve(process.argv[2] ?? 'test/fixture/dist/hydrate/index.js')
const renders = Number(process.argv[3] ?? 200)
const {renderToString} = require(hydratePath)
const {parseHtmlToDocument} = require('@stencil/core/mock-doc')

const page = '<fixture-list count="200"></fixture-list><fixture-async delay="0"></fixture-async>'
const base = {prettyHtml: false, url: '/bench', runtimeLogging: true, timeout: 3500}

const measure = async (label, run) => {
  for (let i = 0; i < 10; i++) await run() // warm up
  const cpuBefore = process.cpuUsage()
  const startedAt = performance.now()
  let bytes = 0
  for (let i = 0; i < renders; i++) bytes += (await run()) ?? 0
  const cpu = process.cpuUsage(cpuBefore)
  const cpuMs = (cpu.user + cpu.system) / 1000 / renders
  const wallMs = (performance.now() - startedAt) / renders
  console.log(`${label.padEnd(34)} cpu ${cpuMs.toFixed(2).padStart(7)} ms/render  wall ${wallMs.toFixed(2).padStart(7)} ms  ${Math.round(bytes / renders)} bytes`)
  return cpuMs
}

const render = options => async () => (await renderToString(page, {...base, ...options})).html.length

const reference = await measure('current options', render({}))
await measure('runtimeLogging: false', render({runtimeLogging: false}))
await measure('removeUnusedStyles: false', render({removeUnusedStyles: false}))
await measure('excludeComponents: [fixture-tile]', render({excludeComponents: ['fixture-tile']}))

// the second parse pass of a fragment response, on its own
const {html} = await renderToString(page, base)
await measure('fragment extraction (2nd parse)', async () => {
  const document = parseHtmlToDocument(html)
  return document.querySelector('head').toString().length + document.querySelector('body').toString().length
})
console.log(`reference ${reference.toFixed(2)} ms/render`)
