// DreamTerms v0.1 — node tests (pure core + mastery).
// Bundles src/core.ts and src/mastery.ts with esbuild, then asserts.
// Run: npm test
import { execFileSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
const coreOut = path.join(tmpDir, 'dt-core-test.mjs');
const masteryOut = path.join(tmpDir, 'dt-mastery-test.mjs');

execFileSync(ESBUILD, ['--bundle', path.join(serviceDir, 'src', 'core.ts'), '--format=esm', `--outfile=${coreOut}`], { stdio: 'pipe', shell: process.platform === 'win32' && ESBUILD.endsWith('.cmd') });
execFileSync(ESBUILD, ['--bundle', path.join(serviceDir, 'src', 'mastery.ts'), '--format=esm', `--outfile=${masteryOut}`], { stdio: 'pipe', shell: process.platform === 'win32' && ESBUILD.endsWith('.cmd') });

const core = await import(pathToFileURL(coreOut).href);
const mastery = await import(pathToFileURL(masteryOut).href);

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

// --- canonicalize -----------------------------------------------------------
await check('canonicalize is key-order independent', () => {
  const a = core.canonicalize({ b: 1, a: { d: 4, c: 3 } });
  const b = core.canonicalize({ a: { c: 3, d: 4 }, b: 1 });
  assert.equal(a, b);
  assert.equal(a, '{"a":{"c":3,"d":4},"b":1}');
});

await check('canonicalize drops undefined like JSON.stringify', () => {
  assert.equal(core.canonicalize({ a: 1, b: undefined }), '{"a":1}');
  assert.equal(core.canonicalize([1, undefined, 3]), '[1,null,3]');
});

// --- P7: one canonical JSON (dreamnet.canonical-json.v1) ---------------------
await check('P7: canonical JSON version is pinned', () => {
  assert.equal(core.CANONICAL_JSON_VERSION, 'dreamnet.canonical-json.v1');
});

await check('P7: pinned test vector, both lines', () => {
  assert.equal(core.canonicalize({ b: 1, a: { d: 4, c: 3 } }), '{"a":{"c":3,"d":4},"b":1}');
  assert.equal(
    core.canonicalize({ z: [1, undefined, { b: 2, a: 1 }], a: undefined, n: 1.5, s: 'x' }),
    '{"n":1.5,"s":"x","z":[1,null,{"a":1,"b":2}]}',
  );
});

await check('P7: legacy chain (pre-unification fixture) still verifies', async () => {
  const { readFileSync } = await import('node:fs');
  const fixture = JSON.parse(readFileSync(new URL('./legacy-chain.fixture.json', import.meta.url), 'utf8'));
  assert.equal(fixture.service, 'dreamterms');
  const checks = await core.verifyChain(fixture.chain);
  assert.ok(checks.every((c) => c.ok), JSON.stringify(checks.filter((c) => !c.ok)));
});

// FNV-1a (spec §1: offset basis 2166136261, prime 16777619) — test-only helper
// for building a synthetic legacy receipt. The envelope code never computes it.
function fnv1a(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return 'fnv1a-' + (h >>> 0).toString(16).padStart(8, '0');
}

await check('P7: re-hash envelope carries a legacy FNV-1a receipt forward', async () => {
  const legacyBytes = JSON.stringify({ input: { title: 'old deal' }, output: { id: 'old-1' } });
  const source = {
    originalReceiptDigest: fnv1a(legacyBytes),
    originalReceiptHashAlgorithm: 'FNV-1a',
    originalReceiptLocation: 'cas:legacy/old-1',
    originalReceiptBytes: legacyBytes,
    originalInput: { title: 'old deal' },
    originalOutput: { id: 'old-1' },
    migrationNote: 'FNV-1a → SHA-256 unification (test migration, 2026-12-06)',
  };
  const { envelope, detail } = await core.createRehashEnvelope({
    source,
    parentDigest: null,
    priorReceiptHash: null,
    actor: { id: 'dreamterms', role: 'service' },
    artifactType: 'DREAMTERMS_NEGOTIATION',
    host: 'test',
  });
  assert.equal(envelope.receiptType, 'fnv1a-rehash');
  assert.equal(detail.originalReceiptDigest, source.originalReceiptDigest, 'original digest recorded verbatim');
  const checks = await core.verifyRehashEnvelope(envelope, source);
  assert.ok(checks.every((c) => c.ok), JSON.stringify(checks.filter((c) => !c.ok)));
  // The envelope never validates the FNV-1a digest: a wrong FNV-1a string
  // still verifies (verbatim recording only — the SHA-256 fields are the evidence).
  const wrongFnv = { ...source, originalReceiptDigest: 'fnv1a-deadbeef' };
  const { envelope: env2 } = await core.createRehashEnvelope({
    source: wrongFnv,
    parentDigest: null,
    priorReceiptHash: null,
    actor: { id: 'dreamterms', role: 'service' },
    artifactType: 'DREAMTERMS_NEGOTIATION',
    host: 'test',
  });
  const checks2 = await core.verifyRehashEnvelope(env2, wrongFnv);
  assert.ok(checks2.every((c) => c.ok), 'wrong FNV-1a digest must still verify — it is recorded, never validated');
  // But tampered source BYTES must fail: the SHA-256 re-hash is the evidence.
  const tampered = { ...source, originalReceiptBytes: legacyBytes + ' ' };
  const checks3 = await core.verifyRehashEnvelope(envelope, tampered);
  assert.ok(checks3.some((c) => !c.ok), 'tampered source bytes must fail the re-hash check');
});

// --- sha256 -----------------------------------------------------------------
await check('sha256 known vector', async () => {
  assert.equal(await core.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

// --- envelopes ---------------------------------------------------------------
const ACTOR = { id: 'dreamterms', role: 'service' };
async function makeEnv(overrides = {}) {
  return core.createEnvelope({
    receiptType: 'negotiation.created',
    input: { title: 't' },
    output: { id: 'x' },
    parentDigest: null,
    priorReceiptHash: null,
    actor: ACTOR,
    artifactType: 'DREAMTERMS_NEGOTIATION',
    host: 'test',
    ...overrides,
  });
}

await check('envelope create -> verify round-trips', async () => {
  const e = await makeEnv();
  const checks = await core.verifyEnvelope(e);
  assert.ok(checks.every((c) => c.ok), JSON.stringify(checks));
  assert.equal(e.signature, null, 'v0.1 is unsigned');
  assert.equal(e.appendOnly, true);
  assert.equal(e.authorityGranted, false);
});

await check('tampered payload fails verification', async () => {
  const e = await makeEnv();
  const tampered = { ...e, payload: { ...e.payload, output: { id: 'EVIL' } } };
  const checks = await core.verifyEnvelope(tampered);
  assert.ok(checks.some((c) => !c.ok), 'tamper must fail at least one check');
  assert.ok(checks.find((c) => c.name === 'output-hash' && !c.ok), 'output-hash must fail');
});

await check('chain verifies; broken parent link fails', async () => {
  const e1 = await makeEnv();
  const e2 = await makeEnv({ parentDigest: e1.envelopeDigest, priorReceiptHash: e1.envelopeDigest });
  const e3 = await makeEnv({ parentDigest: e2.envelopeDigest, priorReceiptHash: e2.envelopeDigest });
  const okChecks = await core.verifyChain([e1, e2, e3]);
  assert.ok(okChecks.every((c) => c.ok), JSON.stringify(okChecks));
  const broken = { ...e3, parentDigest: '0'.repeat(64) };
  const badChecks = await core.verifyChain([e1, e2, broken]);
  assert.ok(badChecks.some((c) => !c.ok), 'broken parent link must fail');
});

// --- ZOPA --------------------------------------------------------------------
await check('ZOPA overlap computes the intersection', () => {
  const z = core.computeZopa(
    { priceMin: null, priceMax: 1100, mustHaves: [], terms: ['50% deposit'], tradeables: [], deadline: null, good: '' },
    { priceMin: 900, priceMax: null, mustHaves: [], terms: ['50% deposit'], tradeables: [], deadline: null, good: '' },
  );
  assert.equal(z.verdict, 'overlap');
  assert.deepEqual(z.priceOverlap, { min: 900, max: 1100 });
  assert.deepEqual(z.commonTerms, ['50% deposit']);
});

await check('ZOPA no-deal names the gap', () => {
  const z = core.computeZopa(
    { priceMin: null, priceMax: 800, mustHaves: [], terms: [], tradeables: [], deadline: null, good: '' },
    { priceMin: 1000, priceMax: null, mustHaves: [], terms: [], tradeables: [], deadline: null, good: '' },
  );
  assert.equal(z.verdict, 'no-deal');
  assert.equal(z.priceGap.gap, 200);
  assert.ok(z.reasons.join(' ').includes('$200'), 'gap reason must name $200');
});

await check('ZOPA tradeable swaps match mutual wants', () => {
  const z = core.computeZopa(
    { priceMin: null, priceMax: null, mustHaves: [], terms: [], tradeables: [{ item: 'rush delivery', wants: 'extra revision' }], deadline: null, good: '' },
    { priceMin: null, priceMax: null, mustHaves: [], terms: [], tradeables: [{ item: 'extra revision', wants: 'rush delivery' }], deadline: null, good: '' },
  );
  assert.equal(z.verdict, 'overlap');
  assert.equal(z.tradeableSwaps.length, 1);
});

// --- stale-voiding -----------------------------------------------------------
await check('stale proposals are detected after a position change', () => {
  const state = {
    positionVersions: { a: 2, b: 1 },
    proposals: [
      { digest: 'p1', status: 'open', positionVersions: { a: 1, b: 1 } },
      { digest: 'p2', status: 'open', positionVersions: { a: 2, b: 1 } },
      { digest: 'p3', status: 'accepted', positionVersions: { a: 1, b: 1 } },
    ],
  };
  const stale = core.staleProposals(state);
  assert.deepEqual(stale.map((p) => p.digest), ['p1'], 'only the open proposal on old versions is stale');
});

// --- walk-away privacy -------------------------------------------------------
await check('public view never contains position contents', () => {
  const state = {
    id: 'n1',
    title: 't',
    parties: { a: { name: 'A', contact: '+15610000000' }, b: { name: 'B' } },
    status: 'open',
    createdAt: '2026-12-05T00:00:00Z',
    headDigest: 'h',
    envelopes: [],
    positionVersions: { a: 1, b: 1 },
    positionDigests: { a: 'da', b: 'db' },
    proposals: [],
    zopaDigest: null,
    termSheetDigest: null,
    termSheetProposal: null,
    confirmations: { a: false, b: false },
  };
  const view = core.publicNegotiationView(state);
  const text = JSON.stringify(view);
  assert.ok(!text.includes('+15610000000'), 'contact phone must not leak into the public view');
  assert.ok(!text.includes('da') || text.includes('positionDigests') === false, 'position digests must not be listed');
  assert.deepEqual(view.positionsSubmitted, { a: true, b: true });
});

// --- mastery -----------------------------------------------------------------
await check('handoff receipt type verifies as a chain genesis', async () => {
  const e = await makeEnv({ receiptType: 'negotiation.handoff_received', input: { introId: 'i1' }, output: { introId: 'i1', status: 'received' } });
  const checks = await core.verifyEnvelope(e);
  assert.ok(checks.every((c) => c.ok), JSON.stringify(checks));
  assert.equal(e.receiptVersion, 'dreamterms.receipt.v1');
});

await check('mastery: all correct passes 8/8', () => {
  const answers = mastery.SCENARIOS.map((s) => ({ scenarioId: s.id, answer: s.correct }));
  const out = mastery.gradeEvaluation(answers);
  assert.equal(out.score, 8);
  assert.equal(out.passed, true);
});

await check('mastery: 6/8 fails', () => {
  const answers = mastery.SCENARIOS.map((s, i) => ({ scenarioId: s.id, answer: i < 6 ? s.correct : (s.correct + 1) % s.options.length }));
  const out = mastery.gradeEvaluation(answers);
  assert.equal(out.score, 6);
  assert.equal(out.passed, false);
});

await check('mastery: public scenarios leak no answers', () => {
  const pub = mastery.publicScenarios();
  assert.equal(pub.length, 8);
  assert.ok(!JSON.stringify(pub).includes('"correct"'), 'correct answers must not be in the public scenarios');
  assert.ok(!pub.some((s) => 'why' in s), 'explanations must not be in the public scenarios');
});

await check('mastery: levels compute honestly', () => {
  assert.equal(mastery.computeLevel(mastery.emptyMasteryRecord(), 0), 'untrained');
  assert.equal(mastery.computeLevel({ ...mastery.emptyMasteryRecord(), passedAt: '2026-12-05T00:00:00Z' }, 0), 'qualified');
  assert.equal(mastery.computeLevel({ ...mastery.emptyMasteryRecord(), passedAt: '2026-12-05T00:00:00Z' }, 3), 'master');
  assert.equal(mastery.computeLevel({ ...mastery.emptyMasteryRecord(), passedAt: '2026-12-05T00:00:00Z' }, 2), 'qualified');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
