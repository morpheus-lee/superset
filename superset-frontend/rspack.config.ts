/**
 * Licensed to the Apache Software Foundation (ASF) under one
 * or more contributor license agreements.  See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership.  The ASF licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License.  You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */
import fs from 'node:fs';
import path from 'node:path';
import { rspack } from '@rspack/core';
import { ReactRefreshRspackPlugin } from '@rspack/plugin-react-refresh';
import { transform } from '@swc/core';
import type { Configuration, RspackPluginInstance } from '@rspack/core';
import type { Configuration as DevServerConfiguration } from '@rspack/dev-server';
import { BundleAnalyzerPlugin } from 'webpack-bundle-analyzer';
import packageConfig from './package.json' with { type: 'json' };
import getProxyConfig, { type AssetManifest } from './rspack.proxy-config.ts';
import {
  APP_DIR,
  createModuleRules,
  createResolveConfig,
} from './tools/rspackConfig.ts';

const BUILD_DIR = path.resolve(APP_DIR, '../superset/static/assets');
const PUBLIC_PATH = '/static/assets/';

/** Write the entrypoint manifest consumed by Flask and the development proxy. */
function assetManifestPlugin(
  updateManifest: (manifest: AssetManifest) => void,
): RspackPluginInstance {
  const pluginName = 'SupersetAssetManifestPlugin';
  return {
    apply(compiler) {
      compiler.hooks.thisCompilation.tap(pluginName, compilation => {
        compilation.hooks.processAssets.tap(
          {
            name: pluginName,
            stage: rspack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
          },
          () => {
            const entrypoints = Object.fromEntries(
              Array.from(compilation.entrypoints, ([name, entrypoint]) => {
                const files = entrypoint
                  .getFiles()
                  .filter(file => !file.includes('.hot-update.'));
                return [
                  name,
                  {
                    css: files
                      .filter(file => file.endsWith('.css'))
                      .map(file => PUBLIC_PATH + file),
                    js: files
                      .filter(file => file.endsWith('.js'))
                      .map(file => PUBLIC_PATH + file),
                  },
                ];
              }),
            );
            const manifest = { app: 'superset', entrypoints };
            compilation.emitAsset(
              'manifest.json',
              new rspack.sources.RawSource(JSON.stringify(manifest, null, 2)),
            );
            if (!compilation.errors.length) {
              updateManifest(manifest);
            }
          },
        );
      });
    },
  };
}

/** Inline PNGs so the Flask error templates work at any route or URL prefix. */
function errorPage(status: 404 | 500) {
  const inlineImage = (filename: string) =>
    `data:image/png;base64,${fs.readFileSync(path.join(APP_DIR, 'src/assets/images', filename)).toString('base64')}`;
  return new rspack.HtmlRspackPlugin({
    template: `./src/assets/staticPages/${status}.html`,
    templateParameters: {
      favicon: inlineImage('favicon.png'),
      errorImage: inlineImage(`error${status}.png`),
    },
    inject: false,
    filename: `${status}.html`,
  });
}

/** Configure the compiler and attach the Flask proxy only for the dev server. */
export default function createConfig(
  env: Record<string, unknown> = {},
  argv: { mode?: Configuration['mode'] } = {},
): Configuration & { devServer?: DevServerConfiguration } {
  const mode = argv.mode ?? 'development';
  const isDevMode = mode !== 'production';
  const isDevServer = Boolean(env.RSPACK_SERVE);
  const nameChunks = env.nameChunks === true || env.nameChunks === 'true';
  const devserverHost = process.env.WEBPACK_DEVSERVER_HOST || '127.0.0.1';
  const devserverPort = process.env.WEBPACK_DEVSERVER_PORT || 9000;
  const backendUrl = env.superset ?? env['--superset'];
  const backendPort = env.supersetPort ?? env['--supersetPort'];
  const backend = {
    url: typeof backendUrl === 'string' ? backendUrl : process.env.superset,
    port:
      typeof backendPort === 'string' ? backendPort : process.env.supersetPort,
  };
  let manifest: AssetManifest | undefined;

  const defaultEntryFilename = isDevMode
    ? '[name].[contenthash:8].entry.js'
    : '[name].[chunkhash].entry.js';

  const defaultChunkFilename = isDevMode
    ? '[name].[contenthash:8].chunk.js'
    : nameChunks
      ? '[name].[chunkhash].chunk.js'
      : '[chunkhash].chunk.js';

  const output = {
    path: BUILD_DIR,
    publicPath: PUBLIC_PATH,
    filename: defaultEntryFilename,
    chunkFilename: defaultChunkFilename,
    clean: !isDevMode,
  } satisfies Configuration['output'];

  const plugins: NonNullable<Configuration['plugins']> = [
    new rspack.ProvidePlugin({
      process: 'process/browser.js',
      ...(isDevMode ? { Buffer: ['buffer', 'Buffer'] } : {}),
    }),
    assetManifestPlugin(nextManifest => {
      manifest = nextManifest;
    }),
    new rspack.DefinePlugin({
      'process.env.WEBPACK_MODE': JSON.stringify(mode),
      'process.env.REDUX_DEFAULT_MIDDLEWARE':
        process.env.REDUX_DEFAULT_MIDDLEWARE,
      'process.env.SCARF_ANALYTICS': JSON.stringify(
        process.env.SCARF_ANALYTICS,
      ),
    }),
    new rspack.CopyRspackPlugin({
      patterns: [
        { from: 'package.json' },
        // Flask registers this worker directly, so it must be a standalone
        // script without the app's shared chunks or dev server runtime.
        {
          from: 'src/service-worker.ts',
          to: '../service-worker.js',
          transform: async (source, filename) =>
            (
              await transform(source.toString(), {
                filename,
                isModule: false,
                jsc: { parser: { syntax: 'typescript' }, target: 'es2015' },
              })
            ).code,
        },
        { from: 'src/assets/images', to: 'images' },
        // maplibre-gl 6's ESM-only build loads its worker from a real URL
        // instead of an inlined blob (see MapLibre.tsx for the matching
        // maplibregl.setWorkerUrl() call). The worker's own bundle does a
        // relative ESM import of its "shared" chunk, so both files must be
        // copied verbatim, unhashed, into the same output directory.
        {
          from: 'node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs',
        },
        {
          from: 'node_modules/maplibre-gl/dist/maplibre-gl-shared.mjs',
        },
      ],
    }),
    errorPage(404),
    errorPage(500),
    new rspack.container.ModuleFederationPluginV1({
      name: 'superset',
      filename: 'remoteEntry.js',
      shared: {
        react: {
          singleton: true,
          eager: true,
          requiredVersion: packageConfig.dependencies.react,
        },
        'react-dom': {
          singleton: true,
          eager: true,
          requiredVersion: packageConfig.dependencies['react-dom'],
        },
        antd: {
          singleton: true,
          requiredVersion: packageConfig.dependencies.antd,
          eager: true,
        },
        '@apache-superset/core': {
          singleton: true,
          eager: true,
        },
        // A subpath is a share key of its own: the key above matches only the
        // exact `'@apache-superset/core'` request, so without this one an
        // extension importing `@apache-superset/core/components` -- which is
        // what the component docs tell it to import -- gets no shared module
        // and bundles its own copy of this package, and of the
        // `@emotion/react` behind it. A component that reads the theme then
        // looks for the host's ThemeContext in that second copy of emotion
        // and throws.
        //
        // Named rather than shared by `'@apache-superset/core/'` prefix: a
        // prefix key also covers the subpaths the host does not itself import
        // and so cannot provide, and for those an extension's `import: false`
        // has no local copy to fall back on -- a silently disconnected module
        // would become a hard "doesn't exist in shared scope" at load time.
        '@apache-superset/core/components': {
          singleton: true,
          eager: true,
        },
      },
    }),
  ];

  if (!process.env.CI && !process.env.BUNDLE_SIZE_STATS) {
    plugins.push(new rspack.ProgressPlugin());
  }

  if (isDevServer) {
    plugins.push(
      new ReactRefreshRspackPlugin({
        exclude: [/node_modules/, /service-worker/],
      }),
    );
  }
  if (!isDevMode) {
    plugins.push(
      new rspack.CssExtractRspackPlugin({
        filename: '[name].[chunkhash].entry.css',
        chunkFilename: '[name].[chunkhash].chunk.css',
      }),
    );
  }
  if (process.env.BUNDLE_ANALYZER) {
    plugins.push(
      new BundleAnalyzerPlugin({ analyzerMode: 'static', openAnalyzer: false }),
    );
  }

  // Type checking runs separately via npm run type.
  const PREAMBLE = [
    ...(isDevMode ? [path.join(APP_DIR, 'src/theme.ts')] : []),
    path.join(APP_DIR, 'src/preamble.ts'),
  ];
  const addPreamble = (entry: string) => [
    ...PREAMBLE,
    path.join(APP_DIR, entry),
  ];

  const config: Configuration & { devServer?: DevServerConfiguration } = {
    mode,
    lazyCompilation: false,
    entry: {
      preamble: PREAMBLE,
      // In dev mode, theme is included in preamble to avoid separate chunk HMR issues
      ...(isDevMode ? {} : { theme: path.join(APP_DIR, 'src/theme.ts') }),
      menu: addPreamble('src/views/menu.tsx'),
      spa: addPreamble('src/views/index.tsx'),
      embedded: addPreamble('src/embedded/index.tsx'),
    },
    cache: {
      type: 'persistent',
      name: isDevServer
        ? 'dev-server'
        : `${mode}-${process.env.BABEL_ENV ?? 'default'}`,
      storage: {
        type: 'filesystem',
        directory: path.join(APP_DIR, '.temp_cache'),
      },
      buildDependencies: ['package-lock.json', 'tsconfig.json'].map(file =>
        path.join(APP_DIR, file),
      ),
      version: JSON.stringify([
        isDevServer,
        nameChunks,
        process.env.BABEL_ENV,
        process.env.REDUX_DEFAULT_MIDDLEWARE,
        process.env.SCARF_ANALYTICS,
      ]),
    },
    output,
    stats: process.env.BUNDLE_SIZE_STATS
      ? { all: false, assets: true, entrypoints: true, errors: true }
      : { preset: 'minimal', colors: process.stdout.isTTY },
    /*
   Silence warning for missing export in @data-ui's internal structure. This
   issue arises from an internal implementation detail of @data-ui. As it's
   non-critical, we suppress it to prevent unnecessary clutter in the build
   output. For more context, refer to:
   https://github.com/williaster/data-ui/issues/208#issuecomment-946966712
   */
    ignoreWarnings: [
      {
        message:
          /export 'withTooltipPropTypes' \(imported as 'vxTooltipPropTypes'\) was not found/,
      },
      {
        message: /Can't resolve.*superset_text/,
      },
    ],
    performance: {
      assetFilter(assetFilename) {
        // don't throw size limit warning on geojson and font files
        return !/\.(map|geojson|woff2)$/.test(assetFilename);
      },
    },
    optimization: {
      sideEffects: true,
      splitChunks: {
        chunks: 'all',
        // increase minSize for devMode to 1000kb because of sourcemap
        minSize: isDevMode ? 1000000 : 20000,
        name: nameChunks ? undefined : false,
        minChunks: 2,
        cacheGroups: {
          // basic stable dependencies
          vendors: {
            priority: 50,
            name: 'vendors',
            test: new RegExp(
              `/node_modules/(${[
                'react',
                'react-dom',
                'redux',
                'react-redux',
                'react-table',
                'react-ace',
                '@rspack.*',
                '@?babel.*',
                'lodash.*',
                'antd',
                '@ant-design.*',
                '.*bootstrap',
                'moment',
                'jquery',
                'core-js.*',
                '@emotion.*',
                'd3',
                'd3-(array|color|scale|interpolate|format|selection|collection|time|time-format)',
              ].join('|')})/`,
            ),
          },
          // viz thumbnails are used in `addSlice` and `explore` page
          thumbnail: {
            name: 'thumbnail',
            test: /thumbnail(Large)?\.(png|jpg)/i,
            priority: 20,
            enforce: true,
          },
        },
      },
      usedExports: 'global',
      minimizer: [
        new rspack.LightningCssMinimizerRspackPlugin({
          minimizerOptions: { targets: packageConfig.browserslist },
        }),
        new rspack.SwcJsMinimizerRspackPlugin({
          minimizerOptions: {
            compress: { drop_console: false },
            mangle: true,
            format: { comments: false },
          },
        }),
      ],
    },
    resolve: createResolveConfig(isDevMode),
    context: APP_DIR,
    module: {
      rules: createModuleRules({
        isDevMode,
        refresh: isDevServer,
        extractCss: !isDevMode,
      }),
    },
    externals: {
      cheerio: 'window',
      'react/lib/ExecutionEnvironment': true,
      'react/lib/ReactContext': true,
    },
    plugins,
    devtool: isDevMode ? 'eval-cheap-module-source-map' : false,
    watchOptions: isDevMode
      ? {
          ignored: [
            '**/node_modules',
            '**/.git',
            '**/lib',
            '**/esm',
            '**/dist',
            '**/.temp_cache',
            '**/coverage',
            '**/*.test.*',
            '**/*.stories.*',
            '**/*.geojson',
          ],
          // Polling supports bind-mounted source files in Docker.
          poll: 2000,
          aggregateTimeout: 500,
        }
      : undefined,
  };

  if (isDevServer) {
    config.devServer = {
      devMiddleware: {
        publicPath: PUBLIC_PATH,
        writeToDisk: true,
      },
      historyApiFallback: true,
      hot: 'only', // HMR only, no page reload fallback
      liveReload: false,
      host: devserverHost,
      port: devserverPort,
      allowedHosts: [
        ...new Set([
          devserverHost,
          'localhost',
          '.localhost',
          '127.0.0.1',
          '::1',
          '.local',
        ]),
      ],
      proxy: [getProxyConfig(backend, () => manifest)],
      client: {
        overlay: {
          errors: true,
          warnings: false,
          runtimeErrors: error => !/ResizeObserver/.test(error.message),
        },
        logging: 'info', // Show HMR messages
        webSocketURL: {
          hostname: '0.0.0.0',
          pathname: '/ws',
          port: 0,
        },
      },
      static: {
        directory: BUILD_DIR,
      },
    };
  }
  return config;
}
