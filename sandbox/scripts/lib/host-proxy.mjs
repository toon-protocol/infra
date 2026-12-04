// A node's free GET surface, as a HOST-run program that is not ours reads it.
//
// scripts/lib/sandbox-endpoints.mjs says why a host cannot dial what a
// sandbox node publishes (a compose-network name) and gives a JS client
// `hostFetch`. A separate binary — the `toon` CLI that `make smoke-release`
// drives — takes no fetch: it reads a connector's self-description at the URL
// it is given and then dials the endpoint that document names. So it is given
// this instead: a loopback server that answers every GET with the node's own
// answer, each compose origin in it moved onto the host (`hostUrl`'s map).
// The program reads `http://relay-connector:3000/ilp` as
// `http://127.0.0.1:3200/ilp` and dials the node there, directly: nothing but
// that one read goes through here, and no packet does.
//
// Sandbox-only, like the map it applies.
//
// `hostProxy(target)` serves in this process. A caller that blocks its event
// loop while the program runs (spawnSync) starts it as a process of its own
// instead, `hostProxyProcess(target)`, which runs this file.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { HOST_REWRITE } from './sandbox-endpoints.mjs';

const ORIGINS = Object.entries(JSON.parse(HOST_REWRITE));

/** `text` with every compose origin replaced by its host origin. */
export function onHost(text) {
  let out = text;
  for (const [from, to] of ORIGINS) out = out.split(from).join(to);
  return out;
}

/**
 * Serve `target`'s GETs on a free loopback port, rewritten by `onHost`.
 * Resolves to `{ url, close }`: `url` is the origin to hand the program.
 */
export function hostProxy(target) {
  const origin = new URL(target).origin;
  const server = createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain' }).end('this proxy serves reads only\n');
      return;
    }
    try {
      const accept = req.headers.accept;
      const upstream = await fetch(`${origin}${req.url}`, { headers: accept ? { accept } : {} });
      const body = onHost(await upstream.text());
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (e) {
      res.writeHead(502, { 'content-type': 'text/plain' }).end(`${origin} did not answer: ${e.message}\n`);
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() });
    });
  });
}

/** The same proxy in a child process. Resolves to `{ url, close }`. */
export function hostProxyProcess(target) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), target], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    let said = '';
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the host proxy for ${target} exited ${code} before it listened`)));
    child.stdout.on('data', (chunk) => {
      said += chunk;
      const line = said.split('\n')[0];
      if (said.includes('\n')) resolve({ url: line, close: () => child.kill() });
    });
  });
}

// Run as a program: `node host-proxy.mjs <target>` prints its origin and serves.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const proxy = await hostProxy(process.argv[2]);
  console.log(proxy.url);
}
