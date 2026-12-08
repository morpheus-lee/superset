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
import { fileURLToPath } from 'node:url';
import { rspack } from '@rspack/core';
import type { Configuration, RuleSetRule, RuleSetUseItem } from '@rspack/core';
import packageConfig from '../package.json' with { type: 'json' };

export const APP_DIR = path.resolve(import.meta.dirname, '..');
const ROOT_DIR = path.resolve(APP_DIR, '..');
const resolveEsmModule = (specifier: string) =>
  fileURLToPath(import.meta.resolve(specifier));

/** Resolve the linked workspaces to source so edits invalidate both builds. */
export function createResolveConfig(
  isDevMode: boolean,
): Configuration['resolve'] {
  const workspaceAliases = Object.fromEntries(
    Object.entries(packageConfig.dependencies)
      .filter(
        ([pkg, location]) =>
          location.startsWith('file:') &&
          fs.existsSync(path.join(APP_DIR, 'node_modules', pkg, 'src')),
      )
      .map(([pkg, location]) => [
        pkg,
        path.resolve(APP_DIR, location.slice('file:'.length), 'src'),
      ]),
  );

  return {
    // resolve modules from `/superset_frontend/node_modules` and `/superset_frontend`
    modules: [
      'node_modules',
      APP_DIR,
      path.resolve(APP_DIR, 'packages'),
      path.resolve(APP_DIR, 'plugins'),
    ],
    alias: {
      ...workspaceAliases,
      '@storybook-shared': path.resolve(APP_DIR, '.storybook/shared'),
      react: path.resolve(path.join(APP_DIR, './node_modules/react')),
      // TODO: remove Handlebars alias once Handlebars NPM package has been updated to
      // correctly support webpack import (https://github.com/handlebars-lang/handlebars.js/issues/953)
      handlebars: 'handlebars/dist/handlebars.js',
      /*
      Prevent the bundler from resolving moment locale
      files, which are unnecessary for this project and causing build warnings.
      This prevents "Module not found" errors for moment locale files.
      */
      'moment/min/moment-with-locales': false,
    },
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.yml', '...'],
    fallback: {
      fs: false,
      vm: false,
      path: false,
      stream: resolveEsmModule('stream-browserify'),
      ...(isDevMode ? { buffer: resolveEsmModule('buffer/') } : {}), // Fix plugin-chart-paired-t-test broken Story
    },
  };
}

/** Configure the installed SWC version for the Emotion and Lodash transforms. */
function createSwcLoader(
  syntax: 'typescript' | 'ecmascript',
  isDevMode: boolean,
  refresh: boolean,
): RuleSetUseItem {
  return {
    loader: 'swc-loader',
    options: {
      jsc: {
        parser: {
          syntax,
          tsx: syntax === 'typescript',
          jsx: syntax === 'ecmascript',
          decorators: false,
          dynamicImport: true,
        },
        transform: {
          react: {
            runtime: 'automatic',
            importSource: '@emotion/react',
            development: isDevMode,
            refresh,
          },
        },
        target: 'es2015',
        loose: true,
        externalHelpers: false,
        experimental: {
          plugins: [
            [
              '@swc/plugin-emotion',
              {
                sourceMap: isDevMode,
                autoLabel: isDevMode ? 'dev-only' : 'never',
                labelFormat: '[local]',
              },
            ],
            [
              '@swc/plugin-transform-imports',
              {
                lodash: {
                  transform: 'lodash/{{member}}',
                  preventFullImport: true,
                  skipDefaultConversion: false,
                },
                'lodash-es': {
                  transform: 'lodash-es/{{member}}',
                  preventFullImport: true,
                  skipDefaultConversion: false,
                },
              },
            ],
          ],
        },
      },
      module: {
        type: 'es6',
      },
    },
  };
}

/** Rules shared by the Superset application and Storybook preview. */
export function createModuleRules({
  isDevMode,
  refresh = false,
  extractCss = false,
}: {
  isDevMode: boolean;
  refresh?: boolean;
  extractCss?: boolean;
}): RuleSetRule[] {
  return [
    {
      test: /datatables\.net.*/,
      loader: 'imports-loader',
      options: {
        additionalCode: 'var define = false;',
      },
    },
    {
      test: /node_modules\/(@deck\.gl|@luma\.gl).*\.js$/,
      loader: 'imports-loader',
      options: {
        additionalCode: 'var module = module || {exports: {}};',
      },
    },
    {
      test: /node_modules\/(geostyler|geostyler-openlayers-parser|geostyler-mapbox-parser|geostyler-sld-parser)\/.*\.js$/,
      resolve: {
        fullySpecified: false,
      },
    },
    {
      test: /\.tsx?$/,
      exclude: [/\.test.tsx?$/, /node_modules/],
      use: [createSwcLoader('typescript', isDevMode, refresh)],
    },
    {
      test: /\.jsx?$/,
      // include source code for plugins, but exclude node_modules and test files within them
      exclude: [/superset-ui.*\/node_modules\//, /\.test.jsx?$/],
      include: [
        new RegExp(`${APP_DIR}/(src|.storybook|plugins|packages)`),
        ...['./src', './.storybook', './plugins', './packages'].map(p =>
          path.resolve(APP_DIR, p),
        ), // redundant but required for windows
        /@encodable/,
      ],
      use: [createSwcLoader('ecmascript', isDevMode, refresh)],
    },
    {
      test: /maplibre-gl[\\/]dist[\\/]maplibre-gl\.mjs$/,
      // MapLibre wraps cross-origin worker URLs at runtime using new URL().
      parser: { url: false },
    },
    {
      test: /ace-builds.*\/worker-.*$/,
      type: 'asset/resource',
    },
    {
      test: /\.css$/,
      include: [APP_DIR, /superset-ui.+\/src/],
      use: [
        extractCss
          ? {
              loader: rspack.CssExtractRspackPlugin.loader,
              options: {
                publicPath: './',
              },
            }
          : 'style-loader',
        {
          loader: 'css-loader',
          options: {
            sourceMap: !isDevMode,
          },
        },
      ],
    },
    /* for css linking images (and viz plugin thumbnails) */
    {
      test: /\.png$/,
      type: 'asset',
      generator: {
        filename: '[name].[contenthash:8][ext]',
      },
    },
    {
      test: /\.svg(\?v=\d+\.\d+\.\d+)?$/,
      issuer: /\.([jt])sx?$/,
      use: [
        {
          loader: '@svgr/webpack',
          options: {
            titleProp: true,
            ref: true,
            // this is the default value for the icon. Using other values
            // here will replace width and height in svg with 1em
            icon: false,
          },
        },
      ],
    },
    {
      test: /\.(jpg|gif)$/,
      type: 'asset/resource',
      generator: {
        filename: '[name].[contenthash:8][ext]',
      },
    },
    /* for font-awesome */
    {
      test: /\.(woff|woff2|eot|ttf|otf)$/i,
      type: 'asset/resource',
    },
    {
      test: /\.ya?ml$/,
      include: ROOT_DIR,
      loader: 'js-yaml-loader',
    },
    {
      test: /\.geojson$/,
      type: 'asset/resource',
    },
  ];
}
