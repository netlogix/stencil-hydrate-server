import {describe, it, expect, vi} from 'vitest'
import {parseHtmlToDocument, serializeNodeToHtml} from '@stencil/core/mock-doc'
import type {HydrateResults, SerializeDocumentOptions} from '@stencil/core/internal'
import {extractFragments, extractFragmentsByParsing, renderPage, type RenderConfig} from './render'

const buildHydrateResults = (overrides: Partial<HydrateResults> = {}): HydrateResults => ({
  buildId: 'build-1',
  diagnostics: [],
  url: 'http://localhost/',
  host: null,
  hostname: null,
  href: null,
  port: null,
  pathname: null,
  search: null,
  hash: null,
  html: '',
  components: [],
  anchors: [],
  imgs: [],
  scripts: [],
  styles: [],
  staticData: [],
  title: null,
  hydratedCount: 0,
  httpStatus: 200,
  ...overrides
})

const config: RenderConfig = {hydrateTimeout: 3500, excludeComponents: [], removeUnusedStyles: true}
const job = {body: '<p>hi</p>', url: '/page', labels: {}, settings: {}}

describe('renderPage', () => {
  it('passes url, labels and settings through to renderToString and returns a full document as-is', async () => {
    let capturedOptions: SerializeDocumentOptions | undefined
    const inputHtml =
      '<html><head><title>t</title></head><body><esi:include src="/frag" />Hello&nbsp;World</body></html>'

    const renderToString = vi.fn(async (html: string, options?: SerializeDocumentOptions) => {
      capturedOptions = options
      // ESI includes and &nbsp; must not reach Stencil's parser
      expect(html).not.toContain('<esi:include')
      expect(html).not.toContain('&nbsp;')
      // simulate stencil calling the lifecycle hooks with a fake document
      const attributes: Record<string, string> = {}
      const fakeDocument = {
        body: {
          setAttribute: (name: string, value: string) => {
            attributes[name] = value
          },
          removeAttribute: (name: string) => {
            delete attributes[name]
          }
        }
      }
      options?.beforeHydrate?.(fakeDocument as any)
      expect(attributes['data-nlx-ssr-labels']).toBe(JSON.stringify({greeting: 'hi'}))
      expect(attributes['data-nlx-ssr-settings']).toBe(JSON.stringify({theme: 'dark'}))
      options?.afterHydrate?.(fakeDocument as any)
      expect(attributes['data-nlx-ssr-labels']).toBeUndefined()
      expect(attributes['data-nlx-ssr-settings']).toBeUndefined()

      return buildHydrateResults({html, httpStatus: 200})
    })

    const outcome = await renderPage(
      renderToString,
      {body: inputHtml, url: '/page', labels: {greeting: 'hi'}, settings: {theme: 'dark'}},
      config
    )

    expect(renderToString).toHaveBeenCalledTimes(1)
    expect(outcome.result).toBe('ok')
    expect(outcome.html).toBe(inputHtml)
    expect(outcome.httpStatus).toBe(200)
    expect(outcome.buildId).toBe('build-1')
    expect(capturedOptions).toMatchObject({
      prettyHtml: false,
      url: '/page',
      runtimeLogging: true
    })
  })

  it('extracts head+body as a fragment when the input is not a full document, and strips the injected meta charset', async () => {
    const renderToString = vi.fn().mockResolvedValue(
      buildHydrateResults({
        html: '<html><head><meta charset="utf-8"><title>t</title></head><body><p>Hi</p></body></html>',
        httpStatus: 200
      })
    )

    const {html} = await renderPage(renderToString, {...job, body: '<p>Hi</p>'}, config)

    expect(html).not.toContain('<html')
    expect(html).not.toContain('meta charset')
    expect(html).toContain('<title>t</title>')
    expect(html).toContain('<p>Hi</p>')
  })

  it('keeps the injected meta charset in the fragment when the original input already had one', async () => {
    const renderToString = vi.fn().mockResolvedValue(
      buildHydrateResults({
        html: '<html><head><meta charset="utf-8"><title>t</title></head><body><p>Hi</p></body></html>',
        httpStatus: 200
      })
    )

    const {html} = await renderPage(renderToString, {...job, body: '<meta charset="UTF-8"><p>Hi</p>'}, config)

    expect(html).toContain('meta charset="utf-8"')
  })

  it('passes the configured hydrate timeout to renderToString', async () => {
    const renderToString = vi.fn().mockResolvedValue(buildHydrateResults({html: '<p>hi</p>'}))

    await renderPage(renderToString, job, {...config, hydrateTimeout: 3000})

    expect(renderToString).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({timeout: 3000}))
  })

  it('passes the configured excluded components to renderToString', async () => {
    const renderToString = vi.fn().mockResolvedValue(buildHydrateResults({html: '<p>hi</p>'}))

    await renderPage(renderToString, job, {...config, excludeComponents: ['my-button', 'my-wrapper']})

    expect(renderToString).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({excludeComponents: ['my-button', 'my-wrapper']})
    )
  })

  it.each([true, false])('passes removeUnusedStyles %s to renderToString', async removeUnusedStyles => {
    const renderToString = vi.fn().mockResolvedValue(buildHydrateResults({html: '<p>hi</p>'}))

    await renderPage(renderToString, job, {...config, removeUnusedStyles})

    expect(renderToString).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({removeUnusedStyles}))
  })

  it.each([
    ['without a status', null as unknown as number],
    ['with a status of 200 from a meta tag', 200]
  ])('reports a render that exceeded the hydrate timeout %s as timeout, without html', async (_case, httpStatus) => {
    const diagnostics = [
      {
        level: 'error' as const,
        type: 'build',
        header: 'Hydrate Error',
        messageText: 'Hydrate exceeded timeout, waiting on: <my-component>',
        lines: []
      }
    ]
    const renderToString = vi
      .fn()
      .mockResolvedValue(buildHydrateResults({httpStatus, html: '<p>half rendered</p>', diagnostics}))

    const outcome = await renderPage(renderToString, job, config)

    expect(outcome.result).toBe('timeout')
    expect(outcome.html).toBeUndefined()
    expect(outcome.diagnostics).toEqual(diagnostics)
  })

  it('reports a failed render as timeout when it took the whole hydrate timeout, whatever the diagnostic says', async () => {
    const renderToString = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 30))
      return buildHydrateResults({httpStatus: 500})
    })

    const outcome = await renderPage(renderToString, job, {...config, hydrateTimeout: 20})

    expect(outcome.result).toBe('timeout')
    expect(outcome.renderMs).toBeGreaterThanOrEqual(20)
  })

  it('reports other non-200 statuses as hydration_error, without html', async () => {
    const renderToString = vi.fn().mockResolvedValue(buildHydrateResults({httpStatus: 404, html: '<p>nope</p>'}))

    const outcome = await renderPage(renderToString, job, config)

    expect(outcome.result).toBe('hydration_error')
    expect(outcome.httpStatus).toBe(404)
    expect(outcome.html).toBeUndefined()
  })

  it('lets an error from renderToString propagate', async () => {
    const renderToString = vi.fn().mockRejectedValue(new Error('boom'))

    await expect(renderPage(renderToString, job, config)).rejects.toThrow('boom')
  })
})

describe('extractFragments', () => {
  // Serialized with the options Stencil's renderToString uses (see normalizeSerializationOptions in
  // @stencil/core/internal/hydrate/runner.js), so these are documents as the cut sees them.
  const serializeLikeStencil = (html: string) =>
    serializeNodeToHtml(
      parseHtmlToDocument(html) as any,
      {
        prettyHtml: false,
        approximateLineWidth: -1,
        removeEmptyAttributes: true,
        removeAttributeQuotes: false,
        removeBooleanAttributeQuotes: false,
        removeHtmlComments: false,
        fullDocument: true,
        serializeShadowRoot: 'declarative-shadow-dom',
        outerHtml: false
      } as any
    )

  const inputs = [
    '<html data-stencil-build="b1" class="hydrated"><head><meta charset="utf-8"><style>.a{color:red}</style><title>T</title></head><body><p class="a" data-x="">Text &amp; <b>bold</b> &lt;tag&gt;</p><!-- ESI include: "/frag" --></body></html>',
    '<meta charset="UTF-8"><title>T</title><p>x</p>',
    '<meta charset="utf-8"><link rel="stylesheet" href="/a.css"><script>var a = "<b>";</script><p>hi<br>there</p><textarea>  a </textarea><pre>\n x</pre>',
    '<meta charset="utf-8"><input disabled value=""><svg viewBox="0 0 1 1"><path d="M0 0"/></svg><template><span>t</span></template>',
    '<html><head><meta charset="utf-8"></head><body class="page"><div style="color: red" hidden>é ü — \u00a0 &amp;nbsp;</div><!-- nlx-ssr-nbsp --><p title="</body>">y</p></body></html>'
  ]

  it.each(inputs.map((input, index) => [index, input]))(
    'cuts out the same fragment as re-parsing document %i',
    (_index, input) => {
      const document = serializeLikeStencil(input)

      for (const removeMetaCharsetTag of [false, true]) {
        expect(extractFragments(document, removeMetaCharsetTag)).toBe(
          extractFragmentsByParsing(document, removeMetaCharsetTag)
        )
      }
    }
  )

  it('keeps dropping declarative shadow DOM from fragments, as re-parsing always did', () => {
    // as Stencil serializes a shadow component, see test/fixture/src/components/fixture-shadow.tsx
    const document =
      '<!doctype html><html data-stencil-build="b6" class="hydrated"><head><meta charset="utf-8"></head><body>' +
      '<fixture-shadow class="sc-fixture-shadow-h hydrated" s-id="1"><template shadowrootmode="open">' +
      '<style sty-id="sc-fixture-shadow">:host{display:block}</style><section class="inner sc-fixture-shadow" c-id="1.0.0.0">' +
      '<slot c-id="1.1.1.0"></slot></section></template><!--r.1--><p>slotted</p></fixture-shadow></body></html>'

    for (const removeMetaCharsetTag of [false, true]) {
      expect(extractFragments(document, removeMetaCharsetTag)).toBe(
        extractFragmentsByParsing(document, removeMetaCharsetTag)
      )
    }
    expect(extractFragments(document, false)).not.toContain('shadowrootmode')
  })

  it('falls back to re-parsing a document that is not shaped like Stencil output', () => {
    const document = '<html><head><title>T</title></head>\n<body><p>x</p></body></html>'

    expect(extractFragments(document, false)).toBe('<title>T</title><p>x</p>')
  })
})
