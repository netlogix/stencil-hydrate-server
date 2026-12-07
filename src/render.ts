import {parseHtmlToDocument} from '@stencil/core/mock-doc'
import type {Diagnostic, HydrateResults, SerializeDocumentOptions} from '@stencil/core/internal'

export type RenderToString = (html: string | any, options?: SerializeDocumentOptions) => Promise<HydrateResults>

/** The part of a request a worker needs to render it. */
export interface RenderJob {
  body: string
  url?: string
  labels?: unknown
  settings?: unknown
}

/** Settings that are the same for every render, handed to a worker once when it starts. */
export interface RenderConfig {
  hydrateTimeout: number
  excludeComponents: string[]
  removeUnusedStyles: boolean
}

/**
 * What a worker sends back: only what the main thread logs and returns, not the whole
 * `HydrateResults`, which would be copied between the threads for nothing.
 */
export interface RenderOutcome {
  result: 'ok' | 'timeout' | 'hydration_error'
  /** The response body, only set for `ok`. */
  html?: string
  buildId?: string
  httpStatus?: number | null
  diagnostics?: Diagnostic[]
  renderMs: number
}

/**
 * Renders one request: the whole per-request pipeline around Stencil's `renderToString`. Runs
 * inside a worker, so everything CPU bound stays off the thread that answers `/healthz`.
 */
export const renderPage = async (
  renderToString: RenderToString,
  job: RenderJob,
  config: RenderConfig
): Promise<RenderOutcome> => {
  const {body, url, labels, settings} = job
  const convertedBody = convertHtmlSpecialitiesToComments(body)
  const startedAt = Date.now()

  const results = await renderToString(convertedBody, {
    prettyHtml: false,
    url: url,
    runtimeLogging: true,
    timeout: config.hydrateTimeout,
    excludeComponents: config.excludeComponents,
    removeUnusedStyles: config.removeUnusedStyles,
    beforeHydrate: (document: any) => {
      document.body.setAttribute('data-nlx-ssr-labels', JSON.stringify(labels))
      document.body.setAttribute('data-nlx-ssr-settings', JSON.stringify(settings))
    },
    afterHydrate: (document: any) => {
      document.body.removeAttribute('data-nlx-ssr-labels')
      document.body.removeAttribute('data-nlx-ssr-settings')
    }
  })

  const renderMs = Date.now() - startedAt
  const outcome: RenderOutcome = {
    result: 'ok',
    buildId: results?.buildId,
    httpStatus: results?.httpStatus,
    diagnostics: results?.diagnostics,
    renderMs
  }

  // Stencil applies a <meta http-equiv="status"> even to a render that ran into the timeout,
  // so the timeout diagnostic has to be checked on its own.
  const exceededTimeout = hasExceededTimeout(results)

  if (exceededTimeout || results.httpStatus !== 200) {
    // the duration is the fallback for a Stencil version that words the diagnostic differently
    outcome.result = exceededTimeout || renderMs >= config.hydrateTimeout ? 'timeout' : 'hydration_error'
    return outcome
  }

  outcome.html = convertCommentsToHtmlSpecialities(
    isCompleteHtmlDocument(convertedBody)
      ? (results.html ?? '')
      : extractFragments(results.html ?? '', !hasMetaCharsetTag(convertedBody))
  )

  return outcome
}

/**
 * Stencil reports an exceeded `timeout` only as a diagnostic, not as a status of its own.
 *
 * These renders are worth telling apart: Stencil closes the window while component promises may
 * still be pending, and those can keep their copy of the app in memory. The worker that ran such
 * a render is replaced afterwards, which frees whatever it still holds.
 */
const hasExceededTimeout = (results: HydrateResults) =>
  results.diagnostics?.some(diagnostic => diagnostic.messageText?.startsWith('Hydrate exceeded timeout')) ?? false

const esiIncludeRegex = /<esi:include\s+src="([^"]*)"\s*\/?>/g
const nbspRegex = /&nbsp;/g
const esiIncludeCommentRegex = /<!-- ESI include: "([^"]*)" -->/g
const nbspCommentRegex = /<!-- nlx-ssr-nbsp -->/g

const convertHtmlSpecialitiesToComments = (html: string) => {
  return html.replace(esiIncludeRegex, '<!-- ESI include: "$1" -->').replace(nbspRegex, '<!-- nlx-ssr-nbsp -->')
}

const convertCommentsToHtmlSpecialities = (html: string) => {
  return html.replace(esiIncludeCommentRegex, '<esi:include src="$1" />').replace(nbspCommentRegex, '&nbsp;')
}

const isCompleteHtmlDocument = (html: string) => {
  return /<html\b[^>]*>/i.test(html) && /<head\b[^>]*>/i.test(html) && /<body\b[^>]*>/i.test(html)
}

const metaCharsetRegex = /<meta\s[^>]*charset\s*=\s*["']?[^"'\s/>]+["']?[^>]*>/i

const hasMetaCharsetTag = (html: string) => {
  return metaCharsetRegex.test(html)
}

/**
 * The inner HTML of `<head>` and `<body>`, cut out of Stencil's serialized document. Re-parsing
 * the document for that took about two thirds of a render's CPU time; the cut is byte for byte the
 * same as re-parsing for the documents Stencil serializes. Anything not shaped as expected falls
 * back to re-parsing, and so do documents with declarative shadow DOM: re-parsing drops their
 * `<template shadowrootmode>` content, which fragment responses have always been without.
 */
export const extractFragments = (html: string, removeMetaCharsetTag: boolean) => {
  const headStart = html.indexOf('<head')
  const headOpenEnd = html.indexOf('>', headStart) + 1
  const headClose = html.indexOf('</head><body', headOpenEnd)
  const bodyOpenEnd = html.indexOf('>', headClose + '</head><body'.length) + 1
  const bodyClose = html.lastIndexOf('</body>')

  if (
    headStart < 0 ||
    headOpenEnd <= 0 ||
    headClose < 0 ||
    bodyOpenEnd <= 0 ||
    bodyClose < bodyOpenEnd ||
    html.includes('shadowrootmode')
  ) {
    return extractFragmentsByParsing(html, removeMetaCharsetTag)
  }

  let head = html.slice(headOpenEnd, headClose)

  if (removeMetaCharsetTag) {
    head = head.replace('<meta charset="utf-8">', '')
  }

  return head + html.slice(bodyOpenEnd, bodyClose)
}

export const extractFragmentsByParsing = (html: string, removeMetaCharsetTag: boolean) => {
  const document = parseHtmlToDocument(html)

  const headElement = document.querySelector('head')

  if (removeMetaCharsetTag && headElement) {
    const metaCharset = headElement.querySelector('meta[charset="utf-8"]')
    if (metaCharset) {
      metaCharset.remove()
    }
  }

  const head = headElement ? headElement.toString() : ''
  const body = document.querySelector('body') ? document.querySelector('body').toString() : ''

  return head + body
}
