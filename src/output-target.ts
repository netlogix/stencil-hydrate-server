import type {Config} from '@stencil/core'
import type {BuildCtx, CompilerCtx, OutputTargetCustom} from '@stencil/core/internal'
import {copyFile, writeFile, mkdir} from 'fs/promises'
import {join} from 'path'
import {rollup, RollupOptions} from 'rollup'
import resolve from '@rollup/plugin-node-resolve'
import commonjs from '@rollup/plugin-commonjs'

export const hydrateServerOutputTarget = (outputTarget: any): OutputTargetCustom => ({
  type: 'custom',
  name: 'nlx-hydrate-server',
  // An error thrown here is reported by Stencil as a build error, unlike one in the generator.
  validate(config: Config) {
    const {excludeComponents} = outputTarget
    if (
      excludeComponents !== undefined &&
      !(Array.isArray(excludeComponents) && excludeComponents.every((tag: unknown) => typeof tag === 'string'))
    ) {
      throw new Error(
        `nlx-hydrate-server: "excludeComponents" must be an array of strings, got ${JSON.stringify(excludeComponents)}`
      )
    }
  },
  async generator(config: Config, compilerCtx: CompilerCtx, buildCtx: BuildCtx) {
    if ((buildCtx.hydrateAppFilePath || '').length === 0) {
      return
    }

    try {
      const buildDirPath = join(
        buildCtx.config.cacheDir || join(buildCtx.config.rootDir!, '.stencil'),
        'nlx-hydrate-server'
      )
      await mkdir(buildDirPath, {recursive: true})

      const outputDirPath = outputTarget.dir
      await mkdir(outputDirPath, {recursive: true})

      await copyFile(join(__dirname, 'server.js'), join(buildDirPath, 'server.js'))

      await copyFile(buildCtx.hydrateAppFilePath, join(buildDirPath, 'hydrate-app.js'))

      // A default for the environment variable, so that the deployment can still override it.
      const excludeComponents: string[] = outputTarget.excludeComponents ?? []
      const excludeComponentsDefault = excludeComponents.length
        ? `\nprocess.env.HYDRATE_EXCLUDE_COMPONENTS ??= ${JSON.stringify(excludeComponents.join(','))};`
        : ''

      // One file for both sides: the main thread starts the server, which runs this same file
      // again as each render worker. Only the workers load the hydrate app.
      await writeFile(
        join(buildDirPath, 'index.js'),
        `${excludeComponentsDefault}
const {isMainThread} = require('worker_threads');

if (isMainThread) {
    const {createServer} = require('./server.js');
    const PORT = process.env.PORT || 80;

    // A render worker that cannot be started, or a port that cannot be bound, ends the process,
    // so that the container gets restarted.
    const exit = (error) => {
        console.error(error);
        process.exit(1);
    };

    createServer({workerScript: __filename}).then((server) => {
        server.on('error', exit);
        server.listen(PORT, () => console.log('Hydrate server listening on', PORT));
    }, exit);
} else {
    const {runWorker} = require('./server.js');
    const {renderToString} = require('./hydrate-app.js');

    runWorker(renderToString);
}`
      )

      const rollupOptions: RollupOptions = {
        input: join(buildDirPath, 'index.js'),
        treeshake: false,
        // strictRequires keeps each require where it is instead of hoisting it to the top of the
        // bundle, so the main thread never evaluates the hydrate app
        plugins: [commonjs({strictRequires: true}), resolve()]
      }

      const rollupBuild = await rollup(rollupOptions)

      const outputFilePath = join(outputDirPath, 'index.js')

      const rollupOutput = await rollupBuild.generate({
        file: outputFilePath,
        format: 'cjs'
      })

      await compilerCtx.fs.writeFile(outputFilePath, rollupOutput.output[0].code, {immediateWrite: true})
    } catch (e: any) {
      console.log(e)
    }
  }
})
