// `make smoke-release`: the RELEASE RECIPE, end to end, with the `toon` binary
// (infra#60). A release is a maintainer-signed, permanent copy of one tagged
// version of a repo: one full-history git bundle of the tagged commit, optional
// assets, and release notes, kept on Arweave through the store app (kind 5094)
// and named by a kind 30063 event with one kind 3063 per file (relay's
// docs/nips/nip-releases.md). The recipe is the toon-nostr `git` skill's "Make
// a release", sent as its `sending-with-toon-cli` skill says; this script runs
// it in that order, so a change in toon_cli, store, the relay or the skill
// that breaks a release fails here.
//
// Needs a sandbox with the hub's relay AND the store: `make up`, or the
// smaller `make up-topology NODES="relay store" CHAINS=evm`. And a `toon`
// built from toon_cli (TOON_BIN; README §2, "Releases").
//
//   0. the `toon` binary signs from `--tags-file`; the sandbox's hub, relay,
//      store and gateway answer.
//   1. AN AGENT NODE OF ITS OWN: `toon init` in a home made for the run (never
//      yours), funded on anvil, `toon up`, `toon join sandbox` — a channel
//      toward the hub, which is what pays the store and the relay.
//   2. a real git repo with a tag, and one asset. The sandbox has no Blossom
//      server, so the 30617 and the 30618 are published with no objects.
//   3. THE BUNDLE: `git bundle create`, holding exactly refs/tags/<tag name>
//      and needing no other commit; then the SIZE CHECK against the 100 MiB
//      cap, before anything is paid.
//   4. THE PRICE: the store route is found with `toon describe`, and charges a
//      base and a price per KiB; every chunk is signed (`toon event sign
//      --tags-file`) and priced (`toon probe`) before the first send.
//   5. THE UPLOAD: one `toon send` per chunk, each PAID EXACTLY WHAT WAS
//      QUOTED; `ack:<n>` for every chunk but the last, then the txId. The
//      store's own book moves by what the hub forwards.
//   6. each txId is fetched from the local gateway and its sha256 compared
//      with the file sent, BEFORE anything is signed about it.
//   7. one 3063 per file, then the 30063; read back from the relay, the 30063
//      has the right `a`, `e`s, tag name and commit and no `previous`.
//   8. the relay's Releases page lists the release.
//   9. the bundle, fetched from the gateway again, clones to the tagged commit.
//  10. THE TAG MOVES and is released again: the new 30063 replaces the old one,
//      carries `previous` = the old commit, and the Releases page says so.
//
// TWO THINGS THE SANDBOX MAKES DIFFERENT FROM A DEPLOYMENT, both stated where
// they bite: its gateway is plain http and serves a data item only at
// /raw/<txId> (so the 3063s name `http://localhost:3000/raw` where the NIP
// wants an https origin, and the Releases page, which lists https links only,
// shows no gateway link); and its store serves Turbo's free tier only (a
// signed data item up to 107,520 bytes), so the bundle is made to fit —
// just over one 90,000-byte chunk, so that the chunked upload is real.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Contract, JsonRpcProvider, NonceManager, Wallet, parseEther } from 'ethers';
import { nip19 } from 'nostr-tools';

import { hostProxyProcess } from './lib/host-proxy.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url))); // sandbox/

const TOON = resolve(ROOT, process.env.TOON_BIN ?? '../../toon_cli/target/debug/toon');
const ANVIL_URL = process.env.ANVIL_URL ?? 'http://localhost:8545';
const HUB_URL = process.env.HUB_URL ?? 'http://localhost:3200/ilp';
const STORE_CONNECTOR_URL = process.env.STORE_CONNECTOR_URL ?? 'http://localhost:3210/ilp';
const STORE_HEALTH = process.env.STORE_HEALTH_URL ?? 'http://localhost:3300/health';
const RELAY_WS = process.env.RELAY_URL ?? 'ws://localhost:7100';
const RELAY_HTTP = RELAY_WS.replace(/^ws/, 'http');
const GATEWAY = process.env.GATEWAY_URL ?? 'http://localhost:3000';
// What a 3063 names as its gateway: `<gateway>/<txId>` is the download URL
// (the NIP), and this sandbox's gateway serves a data item at /raw/<txId> and
// redirects /<txId> to a sandbox subdomain nothing here resolves.
const RELEASE_GATEWAY = `${GATEWAY}/raw`;

// anvil's first account (ETH) and the FiatToken's minter, both committed
// throwaways (scripts/seed-x402.sh).
const FUNDER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const MINTER_KEY = '0xc511b2aa70776d4ff1d376e8537903dae36896132c90b91d52c1dfbae267cd8b';
const USDC = '0x0A867CA0442383c2A89951244B955AA19b615b58';
const FUND_USDC = 20_000_000n;
const DEPOSIT = 5_000_000n;

const CAP = 104_857_600; // 100 MiB, bundle plus assets
// The piece size the sending skill gives. With `--tags-file` a piece could be
// larger; this one also fits a command-line argument.
const CHUNK = 90_000;
// The store's own gate while it has no spend ceiling (conf/store.conf): the
// SIGNED data item, so the file must leave room for the signature and tags.
const FREE_TIER = 107_520;
const FREE_TIER_ROOM = 2_048;
const BUNDLE_MIME = 'application/x-git-bundle';
// What the hub keeps of a packet it forwards to the store (scripts/peerings.mjs).
const HUB_FEE = 100n;

const TAG = 'v1.0.0';
const RUN = `${Date.now().toString(36)}`;
const REPO_D = `smoke-release-${RUN}`;
const WORK = join(ROOT, '.toon-client', `smoke-release-${RUN}`);
const HOME = join(WORK, 'home');

let failures = 0;
const step = (name) => console.log(`\n\x1b[1m== ${name}\x1b[0m`);
const ok = (msg) => console.log(`  \x1b[32mok\x1b[0m   ${msg}`);
const bad = (msg) => { failures += 1; console.log(`  \x1b[31mFAIL\x1b[0m ${msg}`); };
const assert = (cond, msg) => { if (cond) ok(msg); else bad(msg); return Boolean(cond); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const short = (s) => `${String(s).slice(0, 12)}…`;
const tagOf = (event, name) => event.tags.find((t) => t[0] === name)?.[1];
const tagsOf = (event, name) => event.tags.filter((t) => t[0] === name);

// ── the agent node, and how it ends ─────────────────────────────────────────
let supervisor = null;
let hubProxy = null;
// The `toon-<id>-relay` containers on this machine: the agent node's own relay
// is one, and whichever appears during `toon up` is this run's.
const relayContainers = () => spawnSync('docker', ['ps', '-a', '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout
  .split('\n').filter((name) => /^toon-[0-9a-f]+-relay$/.test(name));
let relaysBefore = [];
function stopNode() {
  hubProxy?.close();
  hubProxy = null;
  if (supervisor === null) return;
  const child = supervisor;
  supervisor = null;
  // `toon down` stops the supervisor, its connector and its relay container;
  // TERM, then KILL, are for a supervisor that did not go.
  spawnSync(TOON, ['down', '--json'], { env: toonEnv, cwd: WORK, encoding: 'utf8' });
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
  spawnSync('sh', ['-c', `i=0; while kill -0 ${child.pid} 2>/dev/null && [ $i -lt 60 ]; do sleep 0.5; i=$((i+1)); done; kill -9 ${child.pid} 2>/dev/null`]);
  // And its relay container, if that is still there: only one this run started.
  const left = relayContainers().filter((name) => !relaysBefore.includes(name));
  if (left.length > 0) spawnSync('docker', ['rm', '-f', ...left], { stdio: 'ignore' });
}
function finish() {
  stopNode();
  if (failures === 0) {
    console.log(`\n\x1b[32mRELEASE SMOKE OK: ${REPO_D}@${TAG} was released, read back, cloned from its bundle, and released again.\x1b[0m`);
    process.exit(0);
  }
  console.error(`\nRELEASE SMOKE FAILED: ${failures} check(s).`);
  process.exit(1);
}
function fatal(msg) {
  bad(msg);
  console.error(`\n(the run's files are kept in ${WORK})`);
  finish();
}
process.on('SIGINT', () => { stopNode(); process.exit(130); });
process.on('SIGTERM', () => { stopNode(); process.exit(143); });
process.on('uncaughtException', (e) => fatal(`the smoke itself failed: ${e.stack ?? e}`));
process.on('unhandledRejection', (e) => fatal(`the smoke itself failed: ${e?.stack ?? e}`));

// ── running `toon` and `git` ────────────────────────────────────────────────
// HOME is the run's own, so no command here touches the developer's agent node.
const toonEnv = { ...process.env, HOME, TOON_PASSPHRASE_FILE: join(WORK, 'passphrase') };
delete toonEnv.TOON_AGENT_KEY;
function toonRun(args) {
  const ran = spawnSync(TOON, args, { env: toonEnv, cwd: WORK, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (ran.error) throw new Error(`toon could not be run (${TOON}): ${ran.error.message}`);
  return ran;
}
const said = (ran) => `${ran.stdout}${ran.stderr}`.trim().slice(-600);
/** `toon <args> --json`, parsed. Exits the smoke when the command fails. */
function toon(...args) {
  const ran = toonRun([...args, '--json']);
  let json = null;
  try { json = JSON.parse(ran.stdout); } catch { /* reported below */ }
  if (ran.status !== 0 || json === null) fatal(`\`toon ${args.join(' ').slice(0, 200)}\` exited ${ran.status}: ${said(ran)}`);
  return json;
}
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'TOON sandbox', GIT_AUTHOR_EMAIL: 'sandbox@toon.invalid',
    GIT_COMMITTER_NAME: 'TOON sandbox', GIT_COMMITTER_EMAIL: 'sandbox@toon.invalid',
  },
}).trim();

const bearer = (connector) => readFileSync(join(ROOT, 'keys', 'toon', connector, 'operator-bearer.token'), 'utf8').trim();
/** What the store's connector has been paid over its peering, off its own book. */
async function storePaid() {
  const res = await fetch(`${STORE_CONNECTOR_URL.replace(/\/ilp$/, '')}/claims`, { headers: { authorization: `Bearer ${bearer('store-connector')}` } });
  if (!res.ok) throw new Error(`store-connector GET /claims -> ${res.status}`);
  const top = new Map();
  for (const row of await res.json()) {
    if (row.direction !== 'inbound') continue;
    const amount = BigInt(row.cumulative_amount ?? 0);
    if (amount > (top.get(row.channel_id) ?? 0n)) top.set(row.channel_id, amount);
  }
  return [...top.values()].reduce((sum, n) => sum + n, 0n);
}

const query = (filter) => {
  const answer = toon('event', 'query', RELAY_WS, '--filter', JSON.stringify(filter));
  return (Array.isArray(answer) ? answer : answer.events ?? []).sort((a, b) => b.created_at - a.created_at);
};
/** Publish to the hub's relay, a paid write; returns the signed event. */
function publish(kind, tags, content = '') {
  const file = join(WORK, `tags-${kind}-${randomUUID().slice(0, 8)}.json`);
  writeFileSync(file, JSON.stringify(tags));
  const report = toon('event', 'publish', '--kind', String(kind), '--content', content, '--tags-file', file, '--relay', RELAY_WS, '--yes');
  if (report.outcome !== 'published' || !report.event?.id) fatal(`the relay did not take the kind ${kind}: ${JSON.stringify(report).slice(0, 400)}`);
  return report.event;
}

// ═══ 0. what the run stands on ══════════════════════════════════════════════
step('0. the `toon` binary, and the sandbox it releases through');
if (!existsSync(TOON)) {
  console.error(`no toon binary at ${TOON}.\nBuild one in a toon_cli checkout (cargo build --locked) and name it:\n    make smoke-release TOON_BIN=/path/to/toon_cli/target/debug/toon`);
  process.exit(1);
}
mkdirSync(HOME, { recursive: true });
writeFileSync(join(WORK, 'passphrase'), `sandbox-${RUN}\n`, { mode: 0o600 });
{
  const version = toonRun(['--version']);
  const help = toonRun(['event', 'sign', '--help']);
  if (!help.stdout.includes('--tags-file')) fatal(`${TOON} (${version.stdout.trim()}) has no \`toon event sign --tags-file\`: the release recipe signs each chunk from a file. Build toon_cli from a commit that has it.`);
  ok(`${version.stdout.trim()}`);
}
for (const [what, url, hint] of [
  ['the hub', HUB_URL, 'relay'],
  ['the store\'s connector', STORE_CONNECTOR_URL, 'store'],
  ['the store', STORE_HEALTH, 'store'],
  ['the gateway', `${GATEWAY}/ar-io/info`, 'store'],
]) {
  const res = await fetch(url).catch((e) => ({ ok: false, status: e.message }));
  if (!res.ok) fatal(`${what} does not answer at ${url} (${res.status}). This smoke needs the relay and the store: \`make up\`, or \`make up-topology NODES="relay store" CHAINS=evm\` (missing: ${hint}).`);
}
ok(`the hub (${HUB_URL}), the store behind ${STORE_CONNECTOR_URL} and the gateway (${GATEWAY}) answer`);

// ═══ 1. an agent node of its own ════════════════════════════════════════════
step('1. an agent node made for this run, with a channel toward the hub');
// `toon join` reads the hub's self-description and then dials the endpoint it
// names, a compose-network name the host cannot resolve. So it reads the hub
// through scripts/lib/host-proxy.mjs, which names the hub's host port instead:
// what `hostFetch` does for the JS smokes. Only that read goes through it;
// every packet goes straight to the hub.
// (A process of its own: this script waits on each `toon` command.)
hubProxy = await hostProxyProcess(HUB_URL);
const init = toon('init', '--network', 'sandbox', '--clearnet', 'smoke-release.localhost', '--listen', '127.0.0.1:0',
  '--connector-url', `${hubProxy.url}/ilp`, '--relay-url', RELAY_WS);
const owner = init.wallet.agent_identity;
const wallet = init.wallet.chains.evm[0].address;
const npub = nip19.npubEncode(owner);
ok(`toon init: agent identity ${short(owner)} (${short(npub)}), wallet ${wallet}, home ${HOME}`);
{
  const anvil = new JsonRpcProvider(ANVIL_URL, undefined, { cacheTimeout: -1 });
  const funder = new NonceManager(new Wallet(FUNDER_KEY, anvil));
  await (await funder.sendTransaction({ to: wallet, value: parseEther('1') })).wait();
  const usdc = new Contract(USDC, ['function mint(address to, uint256 amount) returns (bool)'], new Wallet(MINTER_KEY, anvil));
  await (await usdc.mint(wallet, FUND_USDC)).wait();
  ok(`funded on anvil: 1 ETH for gas and ${FUND_USDC} USDC base units`);
}
{
  relaysBefore = relayContainers();
  const log = openSync(join(WORK, 'toon-up.log'), 'a');
  supervisor = spawn(TOON, ['up', '--foreground', '--json'], { env: toonEnv, cwd: WORK, stdio: ['ignore', log, log] });
  closeSync(log);
  let exited = null;
  supervisor.on('exit', (code) => { exited = code; });
  let up = false;
  for (let i = 0; i < 150 && !up && exited === null; i += 1) {
    await sleep(1000);
    up = toonRun(['status', '--json']).status === 0;
  }
  if (!up) fatal(`\`toon up --foreground\` did not bring the agent node up${exited === null ? ' in 150s' : ` (it exited ${exited})`}: ${readFileSync(join(WORK, 'toon-up.log'), 'utf8').slice(-800)}`);
  ok('toon up: the connector and its relay run');
}
{
  const joined = toon('join', 'sandbox', '--deposit', String(DEPOSIT), '--yes');
  const channels = toon('channel', 'list');
  ok(`toon join sandbox: a channel of ${DEPOSIT} toward the hub (${JSON.stringify(joined).slice(0, 160)}…)`);
  if (process.env.TOON_SMOKE_DEBUG) console.log(JSON.stringify(channels, null, 2));
}

// ═══ 2. a repo with a tag, and an asset ═════════════════════════════════════
step(`2. a git repo with the tag ${TAG}, announced with no objects (the sandbox has no Blossom server)`);
const repo = join(WORK, 'repo');
mkdirSync(repo);
git(repo, 'init', '-q', '-b', 'main');
writeFileSync(join(repo, 'README.md'), `# ${REPO_D}\n\nA repository made by the sandbox's release smoke.\n`);
// Bytes that do not compress, so the bundle is the size chosen for it: past one
// chunk and inside the free tier. Seeded by the run, so every run stores new
// bytes (a deterministic xorshift, not a secret).
{
  const filler = Buffer.alloc(CHUNK + 6_000);
  let x = (Date.now() & 0x7fffffff) | 1;
  for (let i = 0; i < filler.length; i += 1) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; filler[i] = x & 0xff; }
  writeFileSync(join(repo, 'filler.bin'), filler);
}
git(repo, 'add', '.');
git(repo, 'commit', '-q', '-m', 'first commit');
const rootCommit = git(repo, 'rev-parse', 'HEAD');
writeFileSync(join(repo, 'CHANGELOG.md'), `## ${TAG}\n\nThe first release.\n`);
git(repo, 'add', '.');
git(repo, 'commit', '-q', '-m', `changelog for ${TAG}`);
git(repo, 'tag', '-a', TAG, '-m', `release ${TAG}`);

/** The 30618 for the repo as it stands: refs, and no object mapping. */
function publishState() {
  return publish(30618, [
    ['d', REPO_D],
    ['refs/heads/main', git(repo, 'rev-parse', 'refs/heads/main')],
    [`refs/tags/${TAG}`, git(repo, 'rev-parse', `${TAG}^{commit}`)],
    ['HEAD', 'ref: refs/heads/main'],
  ]);
}
const announcement = publish(30617, [
  ['d', REPO_D], ['name', REPO_D], ['description', 'Made by the TOON sandbox\'s release smoke.'],
  ['r', rootCommit, 'euc'], ['relays', RELAY_WS],
]);
publishState();
const address = `30617:${owner}:${REPO_D}`;
assert(announcement.pubkey === owner, `30617 and 30618 published to ${RELAY_WS}: the repository is ${address.slice(0, 26)}…:${REPO_D}`);

// ═══ the recipe, once per release ═══════════════════════════════════════════
/**
 * Steps 2 to 8 of "Make a release" for the tag as it stands in `repo`.
 * `round` only names the files. Returns what the checks after it need.
 */
async function release(round, notes) {
  const dir = join(WORK, `release-${round}`);
  mkdirSync(dir);

  // ── the bundle, and that it is a bundle of the tag alone ──────────────────
  step(`${round}.3 the bundle of ${TAG}, and the size check before anything is paid`);
  const bundle = join(dir, `${REPO_D}-${TAG}.bundle`);
  git(repo, 'bundle', 'create', '-q', bundle, TAG);
  const commit = git(repo, 'rev-parse', `${TAG}^{commit}`);
  const heads = git(repo, 'bundle', 'list-heads', bundle);
  if (!assert(heads === `${git(repo, 'rev-parse', TAG)} refs/tags/${TAG}`, `the bundle holds exactly refs/tags/${TAG} (${heads})`)) fatal('not a bundle of the tag alone');
  const verify = spawnSync('git', ['bundle', 'verify', bundle], { cwd: repo, encoding: 'utf8' });
  if (!assert(/records a complete history/.test(`${verify.stdout}${verify.stderr}`), 'the bundle records a complete history: it needs no other commit')) fatal('the bundle needs other commits');
  // The asset: a checksum list, small enough to go as one event.
  const asset = join(dir, `${REPO_D}-${TAG}.sha256sums.txt`);
  writeFileSync(asset, `${sha256(readFileSync(bundle))}  ${REPO_D}-${TAG}.bundle\n`);
  const files = [
    { path: bundle, name: `${REPO_D}-${TAG}.bundle`, mime: BUNDLE_MIME },
    { path: asset, name: `${REPO_D}-${TAG}.sha256sums.txt`, mime: 'text/plain' },
  ];
  let total = 0;
  for (const f of files) {
    f.bytes = readFileSync(f.path);
    f.size = statSync(f.path).size;
    f.x = sha256(f.bytes);
    total += f.size;
  }
  if (!assert(total <= CAP, `${files.map((f) => `${f.name} ${f.size}`).join(' + ')} = ${total} bytes, under the ${CAP}-byte cap`)) fatal('over the cap: release nothing');
  // Not the recipe's: this sandbox's store has no spend ceiling.
  for (const f of files) {
    if (f.size > FREE_TIER - FREE_TIER_ROOM) fatal(`${f.name} is ${f.size} bytes: the sandbox's store takes a signed data item up to ${FREE_TIER} (conf/store.conf leaves STORE_TURBO_MAX_ARIO_PER_UPLOAD unset)`);
  }
  assert(files[0].size > CHUNK, `the bundle is larger than one ${CHUNK}-byte chunk, so its upload is chunked`);

  // ── the route and its price ────────────────────────────────────────────────
  step(`${round}.4 the store route, and what every chunk costs`);
  const offered = toon('describe', STORE_CONNECTOR_URL);
  const routes = offered.description?.routes ?? [];
  const route = routes.find((r) => String(r.prefix ?? r.address).endsWith('.store'));
  if (!route) fatal(`\`toon describe ${STORE_CONNECTOR_URL}\` names no route ending in .store: ${JSON.stringify(offered).slice(0, 400)}`);
  const storeAddress = route.prefix ?? route.address;
  const viaHub = (toon('describe', HUB_URL).description?.routes ?? []).find((r) => (r.prefix ?? r.address) === storeAddress);
  const priceOf = (r) => ({ base: BigInt(r?.price ?? r?.base ?? 0), perKib: BigInt(r?.pricePerKib ?? r?.price_per_kib ?? r?.per_kib ?? 0) });
  const atStore = priceOf(route);
  assert(atStore.base > 0n && atStore.perKib > 0n, `${storeAddress} charges a base and a price per KiB at its connector: ${atStore.base} + ${atStore.perKib}/KiB`);
  // What the maintainer pays: the hub's price for the route when it lists one,
  // else the store's plus what the hub keeps.
  const charged = viaHub ? priceOf(viaHub) : { base: atStore.base + HUB_FEE, perKib: atStore.perKib };

  for (const f of files) {
    // "cut one file into chunks": split -b <chunk> -d -a 5
    execFileSync('split', ['-b', String(CHUNK), '-d', '-a', '5', f.path, `${f.path}.chunk.`]);
    const where = dirname(f.path);
    const pieces = readdirSync(where).filter((n) => n.startsWith(`${f.name}.chunk.`) && /\.chunk\.\d{5}$/.test(n)).sort();
    const uploadId = randomUUID();
    f.requests = pieces.map((piece, n) => {
      const tags = [['i', readFileSync(join(where, piece)).toString('base64'), 'blob'], ['bid', '1', 'usdc'], ['output', f.mime]];
      // A file of one piece is one event with no `param` tags.
      if (pieces.length > 1) tags.push(['param', 'uploadId', uploadId], ['param', 'chunkIndex', String(n)], ['param', 'totalChunks', String(pieces.length)]);
      const tagsFile = join(where, `${piece}.tags.json`);
      writeFileSync(tagsFile, JSON.stringify(tags));
      const signed = toonRun(['event', 'sign', '--kind', '5094', '--tags-file', tagsFile]);
      if (signed.status !== 0) fatal(`toon event sign --tags-file ${tagsFile} exited ${signed.status}: ${said(signed)}`);
      const event = JSON.parse(signed.stdout);
      const request = join(where, `${piece}.request.json`);
      writeFileSync(request, JSON.stringify({ event }));
      return { n, request, bytes: statSync(request).size };
    });
    assert(f.requests.length === Math.ceil(f.size / CHUNK), `${f.name}: ${f.requests.length} signed request(s) of at most ${CHUNK} file bytes each`);
  }
  let quoted = 0n;
  for (const f of files) {
    for (const r of f.requests) {
      const probe = toon('probe', storeAddress, '--seal-to', STORE_CONNECTOR_URL, '--body', r.request);
      if (probe.outcome === 'fulfilled') fatal(`the probe of ${f.name} chunk ${r.n} was fulfilled: the route is free, and this smoke is about a paid one`);
      if (probe.complete !== true || probe.cost === undefined) fatal(`the probe of ${f.name} chunk ${r.n} states no cost: ${JSON.stringify(probe).slice(0, 400)}`);
      r.cost = BigInt(probe.cost);
      quoted += r.cost;
      // base + per_kib * ceil(sealed bytes / 1024): the sealed request is the
      // body and a few hundred bytes around it, so the body gives the figure
      // to within two KiB.
      const least = charged.base + charged.perKib * BigInt(Math.ceil(r.bytes / 1024));
      assert(r.cost >= least && r.cost <= least + 2n * charged.perKib,
        `${f.name} chunk ${r.n}: quoted ${r.cost} for a ${r.bytes}-byte request = ${charged.base} + ${charged.perKib}/KiB of the sealed packet (${least} for the body alone)`);
    }
  }
  ok(`the uploads will cost ${quoted} in all, known before the first send`);

  // ── the upload ─────────────────────────────────────────────────────────────
  step(`${round}.5 one \`toon send\` per chunk, each paid what was quoted`);
  const storeBefore = await storePaid();
  let paid = 0n;
  for (const f of files) {
    for (const r of f.requests) {
      const report = toon('send', storeAddress, '--amount', String(r.cost), '--seal-to', STORE_CONNECTOR_URL, '--body', r.request, '--yes');
      if (report.outcome !== 'fulfilled' || report.response?.status !== 200) fatal(`${f.name} chunk ${r.n} was not stored: ${JSON.stringify(report).slice(0, 600)}`);
      paid += BigInt(report.paid);
      assert(BigInt(report.paid) === r.cost, `${f.name} chunk ${r.n}: fulfilled, paid ${report.paid} = the ${r.cost} quoted`);
      const answer = JSON.parse(report.response.body);
      const last = r.n === f.requests.length - 1;
      if (!last) {
        assert(answer.txId === `ack:${r.n}`, `${f.name} chunk ${r.n}: store acknowledged it (${answer.txId})`);
      } else {
        if (!assert(typeof answer.txId === 'string' && /^[A-Za-z0-9_-]{43}$/.test(answer.txId), `${f.name}: the last chunk's answer is an Arweave txId: ${answer.txId}`)) fatal('no txId to release');
        f.txId = answer.txId;
      }
    }
  }
  const sends = files.reduce((n, f) => n + f.requests.length, 0);
  const storeGot = (await storePaid()) - storeBefore;
  const forwarded = paid - HUB_FEE * BigInt(sends);
  assert(paid === quoted, `paid ${paid} over ${sends} sends: exactly the total quoted`);
  assert(storeGot === forwarded, `the store's connector was paid ${storeGot} over its peering: the ${paid} sent less the hub's ${HUB_FEE} a packet (${forwarded}), i.e. its own base + per_kib`);

  // ── each txId, before anything is signed about it ──────────────────────────
  step(`${round}.6 each txId is fetched from the gateway and matches the file sent`);
  for (const f of files) {
    const got = await fetchFile(f.txId);
    if (!assert(got !== null && sha256(got) === f.x, `${f.name}: ${RELEASE_GATEWAY}/${f.txId} returns ${f.size} bytes with sha256 ${short(f.x)}`)) {
      fatal(`${f.name}: the gateway ${got === null ? 'never served the transaction' : `served other bytes (sha256 ${sha256(got)})`}: sign nothing`);
    }
  }

  // ── the 3063s, then the 30063 ──────────────────────────────────────────────
  step(`${round}.7 one 3063 per file, then the 30063`);
  for (const f of files) {
    f.event = publish(3063, [
      ['x', f.x], ['m', f.mime], ['size', String(f.size)],
      ['arweave', f.txId, RELEASE_GATEWAY], ['url', `${RELEASE_GATEWAY}/${f.txId}`],
      ['version', TAG], ['name', f.name], ['commit', commit],
    ]);
  }
  const d = `${REPO_D}@${TAG}`;
  const current = query({ kinds: [30063], authors: [owner], '#a': [address], '#d': [d] });
  const previous = current.length > 0 ? tagOf(current[0], 'commit') : null;
  const releaseEvent = publish(30063, [
    ['d', d], ['a', address], ['version', TAG], ['commit', commit],
    ...files.map((f) => ['e', f.event.id]),
    ...(previous ? [['previous', previous]] : []),
  ], notes);
  ok(`published ${files.length} × 3063 and the 30063 ${short(releaseEvent.id)}${previous ? `, previous ${short(previous)}` : ''}`);
  return { commit, files, d, releaseEvent, previous };
}

/** `<gateway>/<txId>`, waited for: the bundler hands a data item over within seconds. */
async function fetchFile(txId) {
  for (let i = 0; i < 30; i += 1) {
    const res = await fetch(`${RELEASE_GATEWAY}/${txId}`).catch(() => null);
    if (res?.status === 200) return Buffer.from(await res.arrayBuffer());
    await sleep(2000);
  }
  return null;
}

/** The release as a reader finds it: the NIP's filters, the NIP's trust rule. */
function readRelease(made) {
  const found = query({ kinds: [30063], authors: [owner], '#a': [address], '#d': [made.d] });
  if (!assert(found.length === 1 && found[0].id === made.releaseEvent.id, `the relay returns one 30063 for ${made.d}: the one just published`)) return null;
  const event = found[0];
  const a = tagsOf(event, 'a');
  assert(a.length === 1 && a[0][1] === address && event.pubkey === owner, 'its one `a` names the repository, under the key that signed it');
  assert(tagOf(event, 'version') === TAG, `its \`version\` is the tag name ${TAG}`);
  assert(tagOf(event, 'commit') === made.commit, `its \`commit\` is the peeled commit ${short(made.commit)}`);
  const es = tagsOf(event, 'e').map((t) => t[1]);
  assert(es.length === made.files.length && made.files.every((f) => es.includes(f.event.id)), `it has one \`e\` per file (${es.length})`);
  const fileEvents = query({ kinds: [3063], ids: es });
  assert(fileEvents.length === es.length, `the relay returns the ${es.length} 3063s it names`);
  const bundles = fileEvents.filter((e) => tagOf(e, 'm') === BUNDLE_MIME);
  assert(bundles.length === 1, 'exactly one of them is the bundle');
  for (const f of made.files) {
    const e = fileEvents.find((x) => x.id === f.event.id);
    assert(e && tagOf(e, 'x') === f.x && tagOf(e, 'size') === String(f.size) && tagOf(e, 'version') === TAG,
      `${f.name}: its 3063 carries the file's sha256, size and tag name`);
  }
  return { event, bundle: bundles[0] };
}

/** The Releases tab of the repo's page (relay's docs/apps/git.md). */
async function releasesPage() {
  const url = `${RELAY_HTTP}/repo/${npub}/${REPO_D}/releases`;
  const res = await fetch(url).catch((e) => ({ status: e.message, text: async () => '' }));
  return { url, status: res.status, html: await res.text() };
}

// ═══ 3-7. the first release ═════════════════════════════════════════════════
const first = await release(1, `# ${REPO_D} ${TAG}\n\nThe first release, made by the sandbox's release smoke.\n`);
step('1.7b read back from the relay');
const read = readRelease(first);
if (read) assert(tagOf(read.event, 'previous') === undefined, 'a first release carries no `previous`');

// ═══ 8. the Releases page ═══════════════════════════════════════════════════
step('8. the relay\'s Releases page lists the release');
let pages = true;
{
  const page = await releasesPage();
  if (page.status !== 200) {
    pages = false;
    bad(`${page.url} answered ${page.status}: this relay has no Releases tab. Run the sandbox on a relay built from a checkout that has it (RELAY_CONTEXT=/path/to/relay, README §2 "Releases").`);
  } else {
    assert(page.html.includes(`id="release-${TAG}"`), `${page.url} lists ${TAG} (element release-${TAG})`);
    assert(page.html.includes(`/commit/${first.commit}"`), `it shows the release's commit ${first.commit.slice(0, 7)}, linked whole`);
    assert(!/re-released: previously commit/.test(page.html), 'it does not call a first release a re-release');
    for (const f of first.files) {
      assert(page.html.includes(`data-asset="${f.event.id}"`) && page.html.includes(f.x), `it lists ${f.name} with its whole sha256`);
    }
    assert(page.html.includes(`git clone -b ${TAG} ${first.files[0].name}`), `it gives the clone command: git clone -b ${TAG} ${first.files[0].name}`);
    // The page lists https gateways only, and this sandbox's gateway is plain
    // http: said, not failed, so that what a reader sees here is on record.
    const linked = first.files.filter((f) => page.html.includes(`${RELEASE_GATEWAY}/${f.txId}`)).length;
    const said = page.html.match(/No gateway named[^<]*/)?.[0];
    console.log(`  note the page links ${linked} of ${first.files.length} files to the gateway${said ? `, and says "${said.trim()}"` : ''}: it lists https gateways only, and the sandbox's is ${RELEASE_GATEWAY}`);
  }
}

// ═══ 9. clone from the bundle ═══════════════════════════════════════════════
step('9. the bundle, fetched from the gateway, clones to the tagged commit');
if (read) {
  // As a reader: the gateway and txId from the 3063's `arweave` tag, the hash from its `x`.
  const [, txId, gateway] = read.bundle.tags.find((t) => t[0] === 'arweave');
  const res = await fetch(`${gateway}/${txId}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (assert(res.status === 200 && sha256(bytes) === tagOf(read.bundle, 'x'), `${gateway}/${txId} returns bytes whose sha256 is the 3063's \`x\``)) {
    const fetched = join(WORK, 'fetched.bundle');
    writeFileSync(fetched, bytes);
    const clone = join(WORK, 'clone');
    git(WORK, 'clone', '-q', '-b', TAG, fetched, clone);
    const head = git(clone, 'rev-parse', 'HEAD');
    assert(head === first.commit && head === tagOf(read.event, 'commit'), `git clone -b ${TAG} <bundle> checks out ${short(head)}, the released commit`);
    assert(git(clone, 'rev-list', '--count', 'HEAD') === '2' && existsSync(join(clone, 'filler.bin')), 'the clone has the whole history and tree, from the bundle alone');
  }
}

// ═══ 10. the tag moves, and is released again ═══════════════════════════════
step(`10. ${TAG} moves to a new commit and is released again`);
writeFileSync(join(repo, 'CHANGELOG.md'), `## ${TAG}\n\nThe first release, tagged again with a fix.\n`);
git(repo, 'add', '.');
git(repo, 'commit', '-q', '-m', 'a fix that the tag is moved onto');
git(repo, 'tag', '-f', '-a', TAG, '-m', `release ${TAG} again`);
publishState();
// A replaceable event is ordered by created_at, in seconds: the second 30063
// must not share the first's.
await sleep(1100);
const second = await release(2, `# ${REPO_D} ${TAG}\n\nReleased again from a later commit.\n`);
step('2.7b read back from the relay');
assert(second.commit !== first.commit, `the tag moved: ${short(first.commit)} -> ${short(second.commit)}`);
assert(second.previous === first.commit, `the release it replaces was found by the tag's filter, at commit ${short(first.commit)}`);
const reread = readRelease(second);
if (reread) {
  assert(tagOf(reread.event, 'previous') === first.commit, `the new 30063 carries \`previous\` = ${short(first.commit)}, the commit of the one it replaced`);
  const old = query({ kinds: [3063], ids: first.files.map((f) => f.event.id) });
  assert(old.length === first.files.length, 'the first release\'s 3063s are still on the relay: nothing is deleted');
}
step('10b. the Releases page says it was released again');
if (!pages) {
  bad('the Releases page was not checked for "previously commit": this relay has no Releases tab (step 8)');
} else {
  const page = await releasesPage();
  assert(page.status === 200 && page.html.includes(`id="release-${TAG}"`), `${page.url} still lists ${TAG}`);
  const again = page.html.match(/re-released: previously commit\s*<a [^>]*title="([0-9a-f]{40})"[^>]*>([0-9a-f]{7})<\/a>/);
  assert(again !== null && again[1] === first.commit, `it shows "re-released: previously commit ${again?.[2] ?? '?'}", the first release's commit ${short(first.commit)}`);
  assert(page.html.includes(`/commit/${second.commit}"`), `and the new commit ${second.commit.slice(0, 7)} as the release's own`);
  assert(second.files.every((f) => page.html.includes(`data-asset="${f.event.id}"`)) && !first.files.some((f) => f.event.id !== second.files.find((g) => g.name === f.name)?.event.id && page.html.includes(`data-asset="${f.event.id}"`)),
    'it lists the second release\'s files, not the first\'s');
}

finish();
