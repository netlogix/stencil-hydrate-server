import {Config} from '@stencil/core'

// HYDRATE_SERVER_DIST lets the load test build the same app against another version of the package
const {hydrateServerOutputTarget} = require(process.env.HYDRATE_SERVER_DIST ?? '../../dist/output-target.js')

export const config: Config = {
  namespace: 'fixture',
  outputTargets: [
    {type: 'dist-hydrate-script', dir: 'dist/hydrate'},
    hydrateServerOutputTarget({dir: 'dist/ssr-server'})
  ]
}
