// DreamTerms -> DreamClose optional DREAMCLOSE_SERVICE Service Binding handoff tests.
// Covers:
//   1. Positive: finalized/mastered agreement auto-hands off to DREAMCLOSE_SERVICE with Bearer INBOUND_API_KEY,
//      sends dreamconnect.handoff.v1 payload without private contacts/walk-aways, records negotiation.close_handoff
//      envelope, and passes full /verify!
//   2. Negative (missing INBOUND_API_KEY): dispatchDreamCloseHandoff fails closed without calling remote service.
//   3. Negative (unmastered): fails closed with mastery-required without calling remote service.
//   4. Negative (remote rejects 503/401 or throws network error): fails closed with handedOff=false,
//      accepted Terms state (`status: 'agreed'`) and full cryptographic /verify chain remain 100% intact!
//   5. Positive (explicit retry via POST /negotiations/:id/handoff-close after transient remote failure): succeeds and stays idempotent on replay.
//   6. Negative (no DREAMCLOSE_SERVICE bound): confirm succeeds cleanly and POST /handoff-close fails closed with 503.

import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceDir = path.resolve(__dirname, '..');
const binName = process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild';
const ESBUILD =
  process.env.ESBUILD ||
  [
    path.join(serviceDir, 'node_modules', '.bin', binName),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', 'wrangler', 'node_modules', '.bin', binName) : '',
    '/home/hatch/workspace/dreamnet/cf-unused/node_modules/.bin/esbuild',
  ].find((p) => p && fs.existsSync(p)) ||
  'esbuild';

const tmpDir = os.tmpdir();
const workerOut = path.join(tmpDir, 'dt-close-handoff-worker.mjs');
const masteryOut = path.join(tmpDir, 'dt-close-handoff-mastery.mjs');
const handoffOut = path.join(tmpDir, 'dt-close-handoff-mod.mjs');

const runEsbuild = (entry, out) =>
  execFileSync(ESBUILD, ['--bundle', path.join(serviceDir, entry), '--format=esm', `--outfile=${out}`], {
    stdio: 'pipe',
    shell: process.platform === 'win32' && ESBUILD.endsWith('.cmd'),
  });

runEsbuild('src/index.ts', workerOut);
runEsbuild('src/mastery.ts', masteryOut);
runEsbuild('src/close-handoff.ts', handoffOut);

const mod = await import(pathToFileURL(workerOut).href);
const worker = mod.default;
const { SingleWriter } = mod;
const mastery = await import(pathToFileURL(masteryOut).href);
const handoffMod = await import(pathToFileURL(handoffOut).href);

class FakeKV {
  constructor() {
    this.store = new Map();
  }
  async get(key) {
    return this.store.has(key) ? this.store.get(key) : null;
  }
  async put(key, value) {
    this.store.set(key, value);
  }
  async delete(key) {
    this.store.delete(key);
  }
  async list({ prefix = '' } = {}) {
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
    return { keys, list_complete: true, cursor: '' };
  }
}

class FakeSql {
  constructor(db) {
    this.db = db;
  }
  exec(query, ...params) {
    const stmt = this.db.prepare(query);
    if (/^\s*SELECT/i.test(query)) {
      const rows = stmt.all(...params);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`Expected 1 row, got ${rows.length}`);
          return rows[0];
        },
      };
    }
    stmt.run(...params);
    return { toArray: () => [], one: () => { throw new Error('No rows'); } };
  }
}

class FakeDOState {
  constructor() {
    this.storage = { sql: new FakeSql(new DatabaseSync(':memory:')) };
  }
}

class FakeSingleWriterNamespace {
  constructor(kv) {
    this.kv = kv;
    this.instances = new Map();
  }
  idFromName(name) {
    return { name };
  }
  get(id) {
    if (!this.instances.has(id.name)) {
      this.instances.set(id.name, new SingleWriter(new FakeDOState(), { KV: this.kv }));
    }
    const inst = this.instances.get(id.name);
    return { fetch: (url, init) => inst.fetch(new Request(url, init)) };
  }
}

const KEY = 'test-dreamterms-handoff-key';
let ipCounter = 1;
const nextIp = () => `10.55.0.${ipCounter++}`;

function makeEnv(overrides = {}) {
  const kv = new FakeKV();
  return {
    KV: kv,
    SINGLE_WRITER: new FakeSingleWriterNamespace(kv),
    INBOUND_API_KEY: KEY,
    ...overrides,
  };
}

async function call(env, urlPath, opts = {}) {
  const res = await worker.fetch(
    new Request(`https://dreamterms.test${urlPath}`, {
      method: opts.method ?? 'GET',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': nextIp(),
        ...(opts.auth === false ? {} : { Authorization: `Bearer ${opts.key ?? KEY}` }),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
    env,
  );
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function reachTermSheetReady(env) {
  // Pass mastery
  const answers = mastery.SCENARIOS.map((s) => ({ scenarioId: s.id, answer: s.correct }));
  const ev = await call(env, '/mastery/evaluate', { method: 'POST', body: { answers } });
  assert.equal(ev.status, 200);
  assert.equal(ev.body.passed, true);

  // Create negotiation with private contacts
  const cr = await call(env, '/negotiations', {
    method: 'POST',
    body: {
      title: 'Website & Missed-Call Retrofit',
      partyA: { name: 'DreamNet / Brandon', contact: '+15615550101' },
      partyB: { name: 'Coastal Buyer Co', contact: '+15615550102' },
    },
  });
  assert.equal(cr.status, 201);
  const negId = cr.body.id;

  // Submit both private positions
  const posA = {
    priceMin: 900,
    priceMax: 1500,
    mustHaves: ['50/50 split'],
    terms: ['50% deposit upfront', '50% on handover'],
    tradeables: [],
    deadline: null,
    good: 'clean launch',
  };
  const posB = {
    priceMin: 800,
    priceMax: 1200,
    mustHaves: ['fixed scope'],
    terms: ['50% deposit upfront', '50% on handover'],
    tradeables: [],
    deadline: null,
    good: 'working site',
  };
  assert.equal((await call(env, `/negotiations/${negId}/positions`, { method: 'POST', body: { side: 'a', position: posA } })).status, 200);
  assert.equal((await call(env, `/negotiations/${negId}/positions`, { method: 'POST', body: { side: 'b', position: posB } })).status, 200);

  // Propose + both accept
  const pr = await call(env, `/negotiations/${negId}/proposals`, {
    method: 'POST',
    body: {
      side: 'a',
      action: 'propose',
      terms: { price: 1000, terms: ['50% deposit upfront', '50% on handover'], note: 'standard terms' },
    },
  });
  assert.equal(pr.status, 201);
  const proposalId = pr.body.proposalDigest;
  assert.equal((await call(env, `/negotiations/${negId}/proposals`, { method: 'POST', body: { side: 'a', action: 'accept', proposalId } })).status, 200);
  assert.equal((await call(env, `/negotiations/${negId}/proposals`, { method: 'POST', body: { side: 'b', action: 'accept', proposalId } })).status, 200);

  // Generate term sheet
  const ts = await call(env, `/negotiations/${negId}/term-sheet`);
  assert.equal(ts.status, 200);
  assert.ok(ts.body.digest);

  // Side A confirms first (still open)
  const cA = await call(env, `/negotiations/${negId}/confirm`, { method: 'POST', body: { side: 'a' } });
  assert.equal(cA.status, 200);
  assert.equal(cA.body.status, 'open');

  return { negId, termSheetDigest: ts.body.digest };
}

test('positive: finalized/mastered agreement auto-hands off to DREAMCLOSE_SERVICE without leaking contacts and verifies clean', async () => {
  const receivedCalls = [];
  const mockDreamClose = {
    async fetch(url, init) {
      const headers = new Headers(init?.headers || {});
      const body = JSON.parse(init?.body || '{}');
      receivedCalls.push({ url: String(url), auth: headers.get('Authorization'), body });
      return new Response(
        JSON.stringify({
          ok: true,
          service: 'dreamclose',
          introId: body.introId,
          closeId: `c-handoff-${body.introId}`,
          receiptDigest: 'c'.repeat(64),
          receivedAt: '2026-12-11T10:30:00.000Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  };

  const env = makeEnv({ DREAMCLOSE_SERVICE: mockDreamClose });
  const { negId, termSheetDigest } = await reachTermSheetReady(env);

  // Side B confirms -> status becomes agreed -> triggers DREAMCLOSE_SERVICE handoff
  const cB = await call(env, `/negotiations/${negId}/confirm`, { method: 'POST', body: { side: 'b' } });
  assert.equal(cB.status, 200, JSON.stringify(cB.body));
  assert.equal(cB.body.status, 'agreed');
  assert.equal(cB.body.closeHandoff.handedOff, true);
  assert.equal(cB.body.closeHandoff.status, 'handed_off');
  assert.equal(cB.body.closeHandoff.closeId, `c-handoff-dt-${negId}`);

  assert.equal(receivedCalls.length, 1);
  assert.equal(receivedCalls[0].url, 'https://dreamclose/handoff');
  assert.equal(receivedCalls[0].auth, `Bearer ${KEY}`);
  assert.equal(receivedCalls[0].body.handoffVersion, 'dreamconnect.handoff.v1');
  assert.equal(receivedCalls[0].body.target, 'dreamclose');
  assert.equal(receivedCalls[0].body.introHeadDigest, termSheetDigest);
  assert.equal(receivedCalls[0].body.agent.priceMin, 1000);
  // Privacy check: no phone numbers or private walk-away bounds leaked!
  const serialized = JSON.stringify(receivedCalls[0].body);
  assert.equal(serialized.includes('+15615550101'), false);
  assert.equal(serialized.includes('+15615550102'), false);
  assert.equal(serialized.includes('900'), false);

  // Verify negotiation state & cryptographic chain remain 100% valid
  const view = await call(env, `/negotiations/${negId}`, { auth: false });
  assert.equal(view.body.negotiation.status, 'agreed');
  assert.equal(view.body.negotiation.closeHandoff.closeId, `c-handoff-dt-${negId}`);

  const ver = await call(env, `/negotiations/${negId}/verify`, { auth: false });
  assert.equal(ver.body.verified, true, JSON.stringify(ver.body.checks));

  // Explicit handoff-close retry stays idempotent (0 extra remote calls)
  const retry = await call(env, `/negotiations/${negId}/handoff-close`, { method: 'POST' });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.duplicate, true);
  assert.equal(receivedCalls.length, 1);
});

test('negative: dispatchDreamCloseHandoff fails closed when INBOUND_API_KEY is missing or mastery not passed (0 remote calls)', async () => {
  let remoteCalls = 0;
  const mockDreamClose = {
    async fetch() {
      remoteCalls++;
      return new Response(JSON.stringify({ ok: true, closeId: 'should-never-happen' }), { status: 200 });
    },
  };
  const fakeAgreedState = {
    id: 'neg-fail-closed',
    title: 'Test Deal',
    parties: { a: { name: 'Seller' }, b: { name: 'Buyer' } },
    status: 'agreed',
    confirmations: { a: true, b: true },
    termSheetDigest: 'a'.repeat(64),
    termSheetProposal: 'b'.repeat(64),
    proposals: [
      {
        digest: 'b'.repeat(64),
        side: 'a',
        action: 'propose',
        terms: { price: 1000, terms: ['50/50'], note: '' },
        inReplyTo: null,
        positionVersions: { a: 1, b: 1 },
        status: 'accepted',
        acceptances: ['a', 'b'],
      },
    ],
  };

  const noKeyOutcome = await handoffMod.dispatchDreamCloseHandoff({
    service: mockDreamClose,
    inboundApiKey: undefined,
    masteryPassed: true,
    state: fakeAgreedState,
  });
  assert.equal(noKeyOutcome.attempted, false);
  assert.equal(noKeyOutcome.handedOff, false);
  assert.equal(noKeyOutcome.status, 'failed_closed');
  assert.equal(noKeyOutcome.error, 'inbound-api-key-missing');

  const noMasteryOutcome = await handoffMod.dispatchDreamCloseHandoff({
    service: mockDreamClose,
    inboundApiKey: KEY,
    masteryPassed: false,
    state: fakeAgreedState,
  });
  assert.equal(noMasteryOutcome.attempted, false);
  assert.equal(noMasteryOutcome.handedOff, false);
  assert.equal(noMasteryOutcome.status, 'failed_closed');
  assert.equal(noMasteryOutcome.error, 'mastery-required');

  assert.equal(remoteCalls, 0, 'fail-closed checks must never call DREAMCLOSE_SERVICE.fetch');
});

test('negative: remote rejection (503) or network throw fails closed without corrupting accepted Terms state, and later retry succeeds', async () => {
  let mode = 'reject';
  const mockDreamClose = {
    async fetch(url, init) {
      if (mode === 'reject') {
        return new Response(JSON.stringify({ ok: false, error: 'dreamclose-maintenance' }), { status: 503 });
      }
      if (mode === 'throw') {
        throw new Error('service binding timeout');
      }
      const body = JSON.parse(init?.body || '{}');
      return new Response(
        JSON.stringify({
          ok: true,
          service: 'dreamclose',
          introId: body.introId,
          closeId: `c-handoff-${body.introId}`,
          receiptDigest: 'd'.repeat(64),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  };

  const env = makeEnv({ DREAMCLOSE_SERVICE: mockDreamClose });
  const { negId } = await reachTermSheetReady(env);

  // Finalize while DreamClose rejects with 503
  const cB = await call(env, `/negotiations/${negId}/confirm`, { method: 'POST', body: { side: 'b' } });
  assert.equal(cB.status, 200);
  assert.equal(cB.body.status, 'agreed', 'Accepted Terms state must stay agreed even when remote rejects');
  assert.equal(cB.body.closeHandoff.attempted, true);
  assert.equal(cB.body.closeHandoff.handedOff, false);
  assert.equal(cB.body.closeHandoff.status, 'remote_rejected');
  assert.equal(cB.body.closeHandoff.httpStatus, 503);

  // Verify Terms state & receipt chain are completely uncorrupted
  const view1 = await call(env, `/negotiations/${negId}`, { auth: false });
  assert.equal(view1.body.negotiation.status, 'agreed');
  assert.equal(view1.body.negotiation.confirmations.a, true);
  assert.equal(view1.body.negotiation.confirmations.b, true);
  assert.equal(view1.body.negotiation.closeHandoff, undefined);
  const ver1 = await call(env, `/negotiations/${negId}/verify`, { auth: false });
  assert.equal(ver1.body.verified, true);

  // Explicit retry while service throws -> 502, Terms state still uncorrupted
  mode = 'throw';
  const retryFail = await call(env, `/negotiations/${negId}/handoff-close`, { method: 'POST' });
  assert.equal(retryFail.status, 502);
  assert.equal(retryFail.body.termsStatePreserved, true);
  assert.equal((await call(env, `/negotiations/${negId}/verify`, { auth: false })).body.verified, true);

  // Explicit retry once DreamClose recovers -> 200 + receipted handoff
  mode = 'ok';
  const retryOk = await call(env, `/negotiations/${negId}/handoff-close`, { method: 'POST' });
  assert.equal(retryOk.status, 200, JSON.stringify(retryOk.body));
  assert.equal(retryOk.body.closeHandoff.closeId, `c-handoff-dt-${negId}`);
  assert.equal((await call(env, `/negotiations/${negId}/verify`, { auth: false })).body.verified, true);
});

test('negative: unbound DREAMCLOSE_SERVICE keeps confirm clean and fails closed 503 on explicit /handoff-close', async () => {
  const env = makeEnv({ DREAMCLOSE_SERVICE: undefined });
  const { negId } = await reachTermSheetReady(env);

  const cB = await call(env, `/negotiations/${negId}/confirm`, { method: 'POST', body: { side: 'b' } });
  assert.equal(cB.status, 200);
  assert.equal(cB.body.status, 'agreed');
  assert.equal(cB.body.closeHandoff, undefined);

  const explicit = await call(env, `/negotiations/${negId}/handoff-close`, { method: 'POST' });
  assert.equal(explicit.status, 503);
  assert.equal(explicit.body.error, 'dreamclose-service-not-configured');
  assert.equal(explicit.body.termsStatePreserved, true);
});
