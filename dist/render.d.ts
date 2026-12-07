import type { Diagnostic, HydrateResults, SerializeDocumentOptions } from '@stencil/core/internal';
export type RenderToString = (html: string | any, options?: SerializeDocumentOptions) => Promise<HydrateResults>;
/** The part of a request a worker needs to render it. */
export interface RenderJob {
    body: string;
    url?: string;
    labels?: unknown;
    settings?: unknown;
}
/** Settings that are the same for every render, handed to a worker once when it starts. */
export interface RenderConfig {
    hydrateTimeout: number;
    excludeComponents: string[];
    removeUnusedStyles: boolean;
}
/**
 * What a worker sends back: only what the main thread logs and returns, not the whole
 * `HydrateResults`, which would be copied between the threads for nothing.
 */
export interface RenderOutcome {
    result: 'ok' | 'timeout' | 'hydration_error';
    /** The response body, only set for `ok`. */
    html?: string;
    buildId?: string;
    httpStatus?: number | null;
    diagnostics?: Diagnostic[];
    renderMs: number;
}
/**
 * Renders one request: the whole per-request pipeline around Stencil's `renderToString`. Runs
 * inside a worker, so everything CPU bound stays off the thread that answers `/healthz`.
 */
export declare const renderPage: (renderToString: RenderToString, job: RenderJob, config: RenderConfig) => Promise<RenderOutcome>;
/**
 * The inner HTML of `<head>` and `<body>`, cut out of Stencil's serialized document. Re-parsing
 * the document for that took about two thirds of a render's CPU time; the cut is byte for byte the
 * same as re-parsing for the documents Stencil serializes. Anything not shaped as expected falls
 * back to re-parsing, and so do documents with declarative shadow DOM: re-parsing drops their
 * `<template shadowrootmode>` content, which fragment responses have always been without.
 */
export declare const extractFragments: (html: string, removeMetaCharsetTag: boolean) => any;
export declare const extractFragmentsByParsing: (html: string, removeMetaCharsetTag: boolean) => any;
