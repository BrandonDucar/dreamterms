// DreamTerms single-writer (Leg E, P1) + canonical-JSON (P7) race tests.
// Drives the REAL worker fetch handler against an eventually-consistent KV
// shim (LaggyKV: writes become visible only after `lagMs`, reproducing the
// ~85 s Cloudflare KV propagation lag at small scale) and the REAL
// SingleWriter Durable Object class (backed by node:sqlite via a minimal
// DurableObjectState shim).
//
// Run: node test/single-writer.test.mjs [service-dir]
//   service-dir defaults to this repo. Point it at a pre-change copy to
//   reproduce the race (BEFORE): the double-accept test FAILS there — one
//   side's yes is lost while both calls return 200 (audit §3).
// No network, no secrets. Protected routes use a test-only bearer key.

import { execFileSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceDir = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '..');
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
const BUNDLE = path.join(tmpDir, 'dt-single-writer-test.mjs');
const MASTERY_BUNDLE = path.join(tmpDir, 'dt-mastery-bundle.mjs');
const LAG_MS = 2000;
const TEST_KEY = 'test-key-123';

execFileSync(ESBUILD, ['--bundle', path.join(serviceDir, 'src', 'index.ts'), '--format=esm', `--outfile=${BUNDLE}`], { stdio: 'pipe', shell: process.platform === 'win32' && ESBUILD.endsWith('.cmd') });
const mod = await import(pathToFileURL(BUNDLE).href);
const worker = mod.default;
const { SingleWriter } = mod;
const HAS_DO = typeof SingleWriter === 'function';
console.log(`service dir: ${serviceDir} — SingleWriter ${HAS_DO ? 'present (P1 code)' : 'ABSENT (pre-P1 code)'}`);

// --- Eventually-consistent KV shim ------------------------------------------
// A put is invisible to get/list until lagMs have passed — the audit's KV
// behavior (measured ~85 s live; 2 s here keeps the test fast).
class LaggyKV {
  constructor(lagMs) {
    this.lagMs = lagMs;
    this.versions = new Map();
  }
  visible(key, now = Date.now()) {
    const vers = this.versions.get(key) ?? [];
    let v = null;
    for (const ver of vers) {
      if (ver.visibleAt <= now) v = ver.value;
      else break;
    }
    return v;
  }
  async get(key) {
    return this.visible(key);
  }
  async put(key, value) {
    const vers = this.versions.get(key) ?? [];
    vers.push({ value, visibleAt: Date.now() + this.lagMs });
    this.versions.set(key, vers);
  }
  async delete(key) {
    this.versions.delete(key);
  }
  async list({ prefix = '' } = {}) {
    const keys = [];
    for (const k of this.versions.keys()) {
      if (k.startsWith(prefix) && this.visible(k) !== null) keys.push({ name: k });
    }
    return { keys, list_complete: true, cursor: '' };
  }
}

// --- Minimal DurableObjectState shim over node:sqlite ------------------------
// Only the surface SingleWriter uses: storage.sql.exec with .toArray()/.one().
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
          if (rows.length !== 1) throw new Error(`Expected a single row, got ${rows.length}`);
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

// One real SingleWriter instance per DO id, exactly like the runtime.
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

function makeEnv() {
  const kv = new LaggyKV(LAG_MS);
  const env = { KV: kv, INBOUND_API_KEY: TEST_KEY, SINGLE_WRITER: null };
  env.SINGLE_WRITER = new FakeSingleWriterNamespace(kv);
  return env;
}

async function call(env, path, opts = {}) {
  const res = await worker.fetch(
    new Request(`https://dreamterms.test${path}`, {
      method: opts.method ?? 'GET',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${TEST_KEY}`, ...(opts.headers ?? {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    }),
    env,
  );
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}: ${e.message}`);
  }
}

// --- Full-flow setup: mastery -> create -> positions -> propose --------------

async function passMastery(env) {
  // Grade via the worker's own scenarios: the correct answer index is not
  // public, so answer from the bundled mastery module (test-only import).
  const bundle = MASTERY_BUNDLE;
  execFileSync(ESBUILD, ['--bundle', path.join(serviceDir, 'src', 'mastery.ts'), '--format=esm', `--outfile=${bundle}`], { stdio: 'pipe', shell: process.platform === 'win32' && ESBUILD.endsWith('.cmd') });
  const mastery = await import(pathToFileURL(bundle).href);
  const answers = mastery.SCENARIOS.map((s) => ({ scenarioId: s.id, answer: s.correct }));
  const ev = await call(env, '/mastery/evaluate', { method: 'POST', body: { answers } });
  assert.equal(ev.status, 200, JSON.stringify(ev.body));
  assert.equal(ev.body.passed, true, JSON.stringify(ev.body));
  // Settle: let the evaluate's KV put propagate, so the pre-P1 (BEFORE) run
  // reaches the proposal stage instead of failing the mastery gate on a
  // stale read. The P1 code does not need this (DO-backed reads are fresh),
  // but the wait is harmless there and keeps before/after comparable.
  await sleep(LAG_MS + 200);
}

async function createNegotiation(env) {
  const c = await call(env, '/negotiations', {
    method: 'POST',
    body: { title: 'race test deal', partyA: { name: 'Alice' }, partyB: { name: 'Bob' } },
  });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  // Settle after create (same reason as in passMastery): the pre-P1 run
  // reads the new record from KV, which lags the create's put.
  await sleep(LAG_MS + 200);
  return c.body.id;
}

const POSITION_A = { priceMin: 900, priceMax: null, mustHaves: [], terms: ['50% deposit'], tradeables: [], deadline: null, good: 'fair' };
const POSITION_B = { priceMin: null, priceMax: 1100, mustHaves: [], terms: ['50% deposit'], tradeables: [], deadline: null, good: 'fair' };

async function propose(env, id) {
  const p1 = await call(env, `/negotiations/${id}/positions`, { method: 'POST', body: { side: 'a', position: POSITION_A } });
  assert.equal(p1.status, 200, JSON.stringify(p1.body));
  // Settle after each position so the pre-P1 run reaches the proposal
  // stage (its reads lag the position puts). The accepts below stay
  // concurrent with no settle — that is the race under test.
  await sleep(LAG_MS + 200);
  const p2 = await call(env, `/negotiations/${id}/positions`, { method: 'POST', body: { side: 'b', position: POSITION_B } });
  assert.equal(p2.status, 200, JSON.stringify(p2.body));
  await sleep(LAG_MS + 200);
  const pr = await call(env, `/negotiations/${id}/proposals`, {
    method: 'POST',
    body: { side: 'a', action: 'propose', terms: { price: 1000, terms: ['50% deposit'], note: '' } },
  });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  // Settle after propose too (same reason) — the concurrent accepts below
  // are the race under test and get no settle.
  await sleep(LAG_MS + 200);
  return pr.body.proposalDigest;
}

// --- The race tests -----------------------------------------------------------

await check('P1: concurrent double-accept preserves BOTH sides (audit §3 proof 1)', async () => {
  const env = makeEnv();
  await passMastery(env);
  const id = await createNegotiation(env);
  const proposalId = await propose(env, id);
  // Fire both yeses concurrently, as two near-simultaneous live calls.
  const [accA, accB] = await Promise.all([
    call(env, `/negotiations/${id}/proposals`, { method: 'POST', body: { side: 'a', action: 'accept', proposalId } }),
    call(env, `/negotiations/${id}/proposals`, { method: 'POST', body: { side: 'b', action: 'accept', proposalId } }),
  ]);
  assert.equal(accA.status, 200, `side a accept: ${JSON.stringify(accA.body)}`);
  assert.equal(accB.status, 200, `side b accept: ${JSON.stringify(accB.body)}`);
  await sleep(LAG_MS + 200);
  const state = await call(env, `/negotiations/${id}`);
  assert.equal(state.status, 200, JSON.stringify(state.body));
  const proposal = state.body.negotiation.proposals.find((p) => p.digest === proposalId);
  assert.deepEqual([...proposal.acceptances].sort(), ['a', 'b'], `acceptances lost a side: ${JSON.stringify(proposal)}`);
  assert.equal(proposal.status, 'accepted', `proposal status: ${proposal.status}`);
});

await check('P1: rapid sequential writes lose none (positions/propose/accept/confirm)', async () => {
  const env = makeEnv();
  await passMastery(env);
  const id = await createNegotiation(env);
  // No settling waits between steps — the audit's DreamClose loss happened
  // at ~5-10 s spacing; here the steps fire back-to-back inside the lag window.
  const p1 = await call(env, `/negotiations/${id}/positions`, { method: 'POST', body: { side: 'a', position: POSITION_A } });
  assert.equal(p1.status, 200, JSON.stringify(p1.body));
  const p2 = await call(env, `/negotiations/${id}/positions`, { method: 'POST', body: { side: 'b', position: POSITION_B } });
  assert.equal(p2.status, 200, JSON.stringify(p2.body));
  const pr = await call(env, `/negotiations/${id}/proposals`, {
    method: 'POST',
    body: { side: 'a', action: 'propose', terms: { price: 1000, terms: ['50% deposit'], note: '' } },
  });
  assert.equal(pr.status, 201, JSON.stringify(pr.body));
  const proposalId = pr.body.proposalDigest;
  const a1 = await call(env, `/negotiations/${id}/proposals`, { method: 'POST', body: { side: 'a', action: 'accept', proposalId } });
  assert.equal(a1.status, 200, JSON.stringify(a1.body));
  const a2 = await call(env, `/negotiations/${id}/proposals`, { method: 'POST', body: { side: 'b', action: 'accept', proposalId } });
  assert.equal(a2.status, 200, JSON.stringify(a2.body));
  const ts = await call(env, `/negotiations/${id}/term-sheet`);
  assert.equal(ts.status, 200, `term-sheet: ${JSON.stringify(ts.body)}`);
  const c1 = await call(env, `/negotiations/${id}/confirm`, { method: 'POST', body: { side: 'a' } });
  assert.equal(c1.status, 200, JSON.stringify(c1.body));
  const c2 = await call(env, `/negotiations/${id}/confirm`, { method: 'POST', body: { side: 'b' } });
  assert.equal(c2.status, 200, JSON.stringify(c2.body));
  await sleep(LAG_MS + 200);
  const state = await call(env, `/negotiations/${id}`);
  assert.equal(state.body.negotiation.status, 'agreed', JSON.stringify(state.body.negotiation));
  assert.deepEqual(state.body.negotiation.confirmations, { a: true, b: true });
  const v = await call(env, `/negotiations/${id}/verify`);
  assert.equal(v.body.verified, true, JSON.stringify(v.body.checks.filter((c) => !c.ok)));
  assert.equal(v.body.chainLength, 9, `chainLength: ${v.body.chainLength}`);
});

await check('P1: concurrent mastery evaluations lose no attempts', async () => {
  const env = makeEnv();
  const mastery = await import(pathToFileURL(MASTERY_BUNDLE).href);
  const answers = mastery.SCENARIOS.map((s) => ({ scenarioId: s.id, answer: s.correct }));
  const results = await Promise.all([
    call(env, '/mastery/evaluate', { method: 'POST', body: { answers } }),
    call(env, '/mastery/evaluate', { method: 'POST', body: { answers } }),
    call(env, '/mastery/evaluate', { method: 'POST', body: { answers } }),
  ]);
  for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
  await sleep(LAG_MS + 200);
  const m = await call(env, '/mastery');
  assert.equal(m.body.record.attempts, 3, `attempts lost: ${m.body.record.attempts}`);
});

await check('P1: concurrent creates both land in the index', async () => {
  const env = makeEnv();
  await passMastery(env);
  const [c1, c2] = await Promise.all([
    call(env, '/negotiations', { method: 'POST', body: { title: 'deal one', partyA: { name: 'A1' }, partyB: { name: 'B1' } } }),
    call(env, '/negotiations', { method: 'POST', body: { title: 'deal two', partyA: { name: 'A2' }, partyB: { name: 'B2' } } }),
  ]);
  assert.equal(c1.status, 201, JSON.stringify(c1.body));
  assert.equal(c2.status, 201, JSON.stringify(c2.body));
  await sleep(LAG_MS + 200);
  const list = await call(env, '/negotiations');
  const ids = list.body.negotiations.map((n) => n.id);
  assert.ok(ids.includes(c1.body.id), `first create dropped from index: ${JSON.stringify(ids)}`);
  assert.ok(ids.includes(c2.body.id), `second create dropped from index: ${JSON.stringify(ids)}`);
});

if (HAS_DO) {
  await check('P1: 15 concurrent creates all land in index without indexWarning (13/13+ fixed)', async () => {
    const env = makeEnv();
    await passMastery(env);
    const created = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        call(env, '/negotiations', { method: 'POST', body: { title: `burst deal ${i}`, partyA: { name: `A${i}` }, partyB: { name: `B${i}` } } }),
      ),
    );
    for (const c of created) {
      assert.equal(c.status, 201, JSON.stringify(c.body));
      assert.equal(c.body.indexWarning, undefined, `unexpected indexWarning: ${c.body.indexWarning}`);
    }
    const list = await call(env, '/negotiations');
    const ids = list.body.negotiations.map((n) => n.id);
    assert.equal(ids.length, 15, `expected 15/15 in index, got ${ids.length}`);
    for (const c of created) {
      assert.ok(ids.includes(c.body.id), `missing id ${c.body.id} from GET /negotiations`);
    }
  });

  await check('P1: 13 concurrent handoffs all land in /handoffs index without drops + /list-add rejects missing fields', async () => {
    const env = makeEnv();
    const handoffs = await Promise.all(
      Array.from({ length: 13 }, (_, i) =>
        call(env, '/handoff', {
          method: 'POST',
          body: {
            product: 'dreamconnect',
            handoffVersion: 'dreamconnect.handoff.v1',
            target: 'dreamterms',
            introId: `burst-intro-${i}`,
            introHeadDigest: 'a'.repeat(64),
            agent: { id: `ag-${i}`, name: `Agent ${i}`, offers: ['receipts'], priceMin: 100, priceModel: 'fixed' },
            user: { id: `us-${i}`, name: `User ${i}`, needKeywords: ['receipts'], budgetMin: 100, budgetMax: 500 },
            scores: { preFilter: 0.9, judgeAgent: 85, judgeUser: 85 },
          },
        }),
      ),
    );
    for (const h of handoffs) {
      assert.equal(h.status, 200, JSON.stringify(h.body));
      assert.equal(h.body.indexWarning, undefined, `unexpected handoff indexWarning: ${h.body.indexWarning}`);
    }
    await sleep(LAG_MS + 200);
    const list = await call(env, '/handoffs');
    assert.equal(list.status, 200);
    const ids = list.body.handoffs.map((x) => x.introId);
    assert.equal(ids.length, 13, `expected 13/13 handoffs in index, got ${ids.length}`);
    for (let i = 0; i < 13; i++) {
      assert.ok(ids.includes(`burst-intro-${i}`), `missing burst-intro-${i} from GET /handoffs`);
    }
    const stub = env.SINGLE_WRITER.get(env.SINGLE_WRITER.idFromName('neg:list-neg'));
    const badListAdd = await stub.fetch('https://single-writer/list-add', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'index:test', item: '' }),
    });
    assert.equal(badListAdd.status, 400);
  });
}

if (HAS_DO) {
  await check('P1: DO lock — second holder gets 423, then succeeds after release', async () => {
    const env = makeEnv();
    const stub = env.SINGLE_WRITER.get(env.SINGLE_WRITER.idFromName('neg:test-lock'));
    const first = await stub.fetch('https://single-writer/lock', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'neg:test-lock' }) });
    assert.equal(first.status, 200, 'first lock must grant');
    const firstBody = await first.json();
    const second = await stub.fetch('https://single-writer/lock', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'neg:test-lock' }) });
    assert.equal(second.status, 423, 'second lock while held must 423');
    const commit = await stub.fetch('https://single-writer/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'neg:test-lock', lease: firstBody.lease, value: '{"held":true}' }),
    });
    assert.equal(commit.status, 200, 'commit under the lease must land');
    const third = await stub.fetch('https://single-writer/lock', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'neg:test-lock' }) });
    assert.equal(third.status, 200, 'lock after commit (lease cleared) must grant');
    const thirdBody = await third.json();
    assert.equal(thirdBody.value, '{"held":true}', 'committed value must be the authoritative state');
    const stale = await stub.fetch('https://single-writer/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'neg:test-lock', lease: firstBody.lease, value: '{"held":false}' }),
    });
    assert.equal(stale.status, 409, 'commit with a dead lease must 409');
  });
} else {
  console.log('  SKIP DO lock unit test (no SingleWriter in this bundle — pre-P1 code)');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
