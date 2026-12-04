import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { hostProxy, hostProxyProcess, onHost } from './host-proxy.mjs';

test('a compose origin is moved onto the host, and nothing else is touched', () => {
  const said = JSON.stringify({ httpEndpoint: 'http://relay-connector:3000/ilp', facilitator: 'http://onboarder:4022', other: 'http://example.com:3000/ilp' });
  assert.deepEqual(JSON.parse(onHost(said)), {
    httpEndpoint: 'http://127.0.0.1:3200/ilp', facilitator: 'http://127.0.0.1:4022', other: 'http://example.com:3000/ilp',
  });
});

test('the proxy answers a GET with the node\'s answer, rewritten, and refuses a write', async () => {
  const node = createServer((req, res) => {
    res.writeHead(req.url === '/ilp' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ httpEndpoint: 'http://store-connector:3000/ilp', asked: req.url }));
  });
  await new Promise((r) => node.listen(0, '127.0.0.1', r));
  const proxy = await hostProxy(`http://127.0.0.1:${node.address().port}/ilp`);
  try {
    const read = await fetch(`${proxy.url}/ilp`);
    assert.equal(read.status, 200);
    assert.deepEqual(await read.json(), { httpEndpoint: 'http://127.0.0.1:3210/ilp', asked: '/ilp' });
    assert.equal((await fetch(`${proxy.url}/nothing`)).status, 404);
    assert.equal((await fetch(`${proxy.url}/ilp`, { method: 'POST', body: '{}' })).status, 405);
  } finally {
    proxy.close();
    node.close();
  }
});

test('the proxy as a process of its own serves while its caller is blocked', async () => {
  const node = createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"httpEndpoint":"http://relay-connector:3000/ilp"}'));
  await new Promise((r) => node.listen(0, '127.0.0.1', r));
  const proxy = await hostProxyProcess(`http://127.0.0.1:${node.address().port}/ilp`);
  try {
    assert.deepEqual(await (await fetch(`${proxy.url}/ilp`)).json(), { httpEndpoint: 'http://127.0.0.1:3200/ilp' });
  } finally {
    proxy.close();
    node.close();
  }
});
