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
import http, { type RequestListener } from 'node:http';
import zlib from 'node:zlib';
import { createProxyMiddleware } from 'http-proxy-middleware';
import getProxyConfig from '../rspack.proxy-config.ts';

const HOST = '127.0.0.1';
const HANG_GUARD_MS = 2000;

/** Start an HTTP server on an ephemeral port. */
async function listen(handler: RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('The test server did not open a TCP port');
  }
  return {
    port: address.port,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

/** Exercise the same proxy options passed to Rspack's development server. */
async function startProxy(
  backendPort: number,
  getManifest?: Parameters<typeof getProxyConfig>[1],
) {
  const middleware = createProxyMiddleware(
    getProxyConfig({ url: `http://${HOST}:${backendPort}` }, getManifest),
  );
  return listen((request, response) => middleware(request, response));
}

/** Return the full response or reject if the connection closes early. */
function get(port: number, path = '/dashboard/list/') {
  return new Promise<{ statusCode: number | undefined; body: string }>(
    (resolve, reject) => {
      const request = http.get({ hostname: HOST, port, path }, response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            statusCode: response.statusCode,
            body: Buffer.concat(chunks).toString(),
          }),
        );
        response.on('error', reject);
      });
      request.on('error', reject);
    },
  );
}

test('rewrites compressed HTML using the development asset manifest', async () => {
  const html =
    '<html><head><title>Superset</title></head><body>' +
    '<!-- Bundle js spa START --><script src="/outdated.js"></script><!-- Bundle js spa END -->' +
    '</body></html>';
  const backend = await listen((_request, response) => {
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-encoding': 'zstd',
    });
    response.end(zlib.zstdCompressSync(Buffer.from(html)));
  });
  const proxy = await startProxy(backend.port, () => ({
    app: 'superset',
    entrypoints: { spa: { css: [], js: ['/static/assets/spa.entry.js'] } },
  }));

  try {
    const { statusCode, body } = await get(proxy.port);
    expect(statusCode).toBe(200);
    expect(body).toContain('[DEV] Superset');
    expect(body).toContain(
      '<script src="/static/assets/spa.entry.js"></script>',
    );
    expect(body).not.toContain('/outdated.js');
  } finally {
    await Promise.all([proxy.close(), backend.close()]);
  }
});

test.each([
  { encoding: 'zstd', compress: zlib.zstdCompressSync },
  { encoding: 'gzip', compress: zlib.gzipSync },
  { encoding: undefined, compress: (buffer: Buffer) => buffer },
])(
  'ends the client response when the backend disconnects (encoding: $encoding)',
  async ({ encoding, compress }) => {
    const payload = encoding
      ? `<html><head><title>Superset</title></head><body>${'x'.repeat(20000)}</body></html>`
      : `{"result":"${'x'.repeat(20000)}"}`;
    const compressed = compress(Buffer.from(payload));
    const backend = await listen((_request, response) => {
      response.writeHead(
        200,
        encoding
          ? { 'content-type': 'text/html', 'content-encoding': encoding }
          : { 'content-type': 'application/json' },
      );
      // Give the proxy time to receive the headers before losing the body.
      const { socket } = response;
      response.write(compressed.subarray(0, Math.floor(compressed.length / 2)));
      setTimeout(() => socket?.destroy(), 20);
    });
    const proxy = await startProxy(backend.port);

    let hangGuardTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const hangGuard = new Promise<never>((_resolve, reject) => {
        hangGuardTimer = setTimeout(
          () => reject(new Error('The proxy did not end the client response')),
          HANG_GUARD_MS,
        );
      });
      const settled = await Promise.race([
        get(proxy.port)
          .then(response => ({ response }))
          .catch((error: unknown) => ({ error })),
        hangGuard,
      ]);
      const resetError = expect.objectContaining({ code: 'ECONNRESET' });
      const errorBody = expect.stringContaining('Error requesting');
      const response = expect.objectContaining(
        encoding ? { body: errorBody } : { statusCode: 200 },
      );
      expect(settled).toEqual(
        'error' in settled ? { error: resetError } : { response },
      );
    } finally {
      clearTimeout(hangGuardTimer);
      await Promise.all([proxy.close(), backend.close()]);
    }
  },
  HANG_GUARD_MS + 1000,
);
