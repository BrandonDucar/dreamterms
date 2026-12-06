// DreamTerms v0.1 — node tests (pure core + mastery).
// Bundles src/core.ts and src/mastery.ts with esbuild, then asserts.
// Run: npm test
import { execSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceDir = path.resolve(__dirname, '..');
const ESBUILD = '/home/hatch/workspace/dreamnet/cf-unused/node_modules/.bin/esbuild';

execSync(`${ESBUILD} --bundle ${serviceDir}/src/core.ts --format=esm --outfile=/tmp/dt-core-test.mjs`, { stdio: 'pipe' });
execSync(`${ESBUILD} --bundle ${serviceDir}/src/mastery.ts --format=esm --outfile=/tmp/dt-mastery-test.mjs`, { stdio: 'pipe' });

const core = await import('/tmp/dt-core-test.mjs');
const mastery = await import('/tmp/dt-mastery-test.mjs');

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
