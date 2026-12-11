// DreamTerms v0.1 — Cloudflare Worker.
// Two-sided negotiation with receipted GitRiver envelopes: private positions,
// deterministic ZOPA, proposal loop with stale-voiding, term sheet, verify.
// Mastery gate: creating a negotiation requires a passed mastery evaluation.
// Voice calls go through the verity-twilio-caller worker (opted-in parties only).

import {
  canonicalize,
  sha256Hex,
  createEnvelope,
  verifyChain,
  semanticChecks,
  computeZopa,
  staleProposals,
  publicNegotiationView,
  RECEIPT_VERSION,
  type Envelope,
  type NegotiationState,
  type PositionInput,
  type ProposalRecord,
  type ReceiptType,
} from './core';
import {
  PRINCIPLES,
  gradeEvaluation,
  publicScenarios,
  computeLevel,
  emptyMasteryRecord,
  type MasteryRecord,
} from './mastery';
import {
  BRANDON_NUMBER,
  TWILIO_WORKER_URL,
  isE164,
  placeVoiceCall,
  getVoiceCallStatus,
  inboundTwiml,
  inboundGatherTwiml,
} from './twilio';
import { authCheck, rateLimited, validateTwilioWebhook, type RateKind } from './auth';
import { dispatchDreamCloseHandoff, type DreamCloseHandoffOutcome } from './close-handoff';
import { UI_HTML } from './ui';
import {
  SingleWriter,
  acquireRecord,
  commitRecord,
  listAddRecord,
  readRecord,
  releaseRecord,
} from './single-writer';

export { SingleWriter };

export interface Env {
  KV: KVNamespace;
  TWILIO_CALLER_KEY?: string;
  // Leg F: shared inbound bearer secret (dashboard Worker secret, never in
  // code). Required on every protected route — fail closed when unset.
  INBOUND_API_KEY?: string;
  // Leg E (P1): Durable Object single writer — one DO per record key.
  // See src/single-writer.ts for the design (DO vs D1) and the §3 finding.
  // Optional in the type so unit tests / local dev without the binding run
  // in degraded KV-guard mode (see single-writer.ts); production ALWAYS
  // has it (wrangler.toml declares the binding).
  SINGLE_WRITER?: DurableObjectNamespace;
  // Optional Cloudflare Service Binding to DreamClose for auto-handoff on
  // finalized/mastered agreements (zero Cloudflare Error 1042).
  DREAMCLOSE_SERVICE?: Fetcher;
}

const SERVICE_ACTOR = { id: 'dreamterms', role: 'service' };
const ARTIFACT_TYPE = 'DREAMTERMS_NEGOTIATION';

// ---------------------------------------------------------------------------
// KV helpers
// ---------------------------------------------------------------------------
const negKey = (id: string) => `neg:${id}`;
const envKey = (digest: string) => `env:${digest}`;
const MASTERY_KEY = 'mastery';
const INDEX_KEY = 'index:negotiations';
const HANDOFF_INDEX_KEY = 'index:handoffs';
const HANDOFF_HEAD_KEY = 'handoff:head';

// ---------------------------------------------------------------------------
// DreamConnect handoff (FP-3, 2026-12-06)
// POST /handoff accepts dreamconnect.handoff.v1 — the payload DreamConnect
// has sent since v0.1.0 to a receiver that did not exist (live 404s, still
// marked handed-off sender-side). Validation mirrors the sender's
// handoffPayload() shape (dreamconnect-v01/src/core.ts): public facts +
// scores only, never private positions or contacts. Each accepted handoff
// is recorded as a dreamterms.receipt.v1 envelope
// ('negotiation.handoff_received') on a registry-level chain whose head
// lives under HANDOFF_HEAD_KEY, and indexed under index:handoffs. A
// handoff does NOT create a negotiation: negotiations stay mastery-gated
// and human-driven; the handoff is a receipted arrival record, retrievable
// at GET /handoff/:introId. Re-sending the same introId with the same
// introHeadDigest is idempotent (returns the stored receipt); a different
// head digest for the same introId is a 409 — the intro moved, re-send
// deliberately, do not silently overwrite.
// ---------------------------------------------------------------------------
const HANDOFF_VERSION = 'dreamconnect.handoff.v1';
const HEX64_RE = /^[a-f0-9]{64}$/;

interface HandoffPayload {
  product: string;
  handoffVersion: string;
  target: string;
  introId: string;
  introHeadDigest: string | null;
  agent: { id: string; name: string; offers: string[]; priceMin: number | null; priceModel: string | null };
  user: { id: string; name: string; needKeywords: string[]; budgetMin: number | null; budgetMax: number | null };
  scores: { preFilter: number; judgeAgent: number; judgeUser: number };
}

interface HandoffRecord {
  introId: string;
  target: 'dreamterms';
  payload: HandoffPayload;
  receiptDigest: string;
  receivedAt: string;
}

const handoffKey = (introId: string) => `handoff:${introId}`;

function validateHandoffPayload(body: unknown): { ok: true; payload: HandoffPayload } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') return { ok: false, error: 'need a dreamconnect.handoff.v1 JSON body' };
  const b = body as Record<string, unknown>;
  if (b.handoffVersion !== HANDOFF_VERSION) return { ok: false, error: `handoffVersion must be ${HANDOFF_VERSION}` };
  if (b.target !== 'dreamterms') return { ok: false, error: 'target must be "dreamterms" for this service' };
  if (!isNonEmptyString(b.introId)) return { ok: false, error: 'introId is required' };
  if (!(b.introHeadDigest === null || (typeof b.introHeadDigest === 'string' && HEX64_RE.test(b.introHeadDigest)))) {
    return { ok: false, error: 'introHeadDigest must be 64 lowercase hex or null' };
  }
  const agent = b.agent as Record<string, unknown> | undefined;
  const user = b.user as Record<string, unknown> | undefined;
  if (!agent || !isNonEmptyString(agent.id) || !isNonEmptyString(agent.name)) return { ok: false, error: 'agent { id, name } is required' };
  if (!user || !isNonEmptyString(user.id) || !isNonEmptyString(user.name)) return { ok: false, error: 'user { id, name } is required' };
  const scores = b.scores as Record<string, unknown> | undefined;
  const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
  if (!scores || !num(scores.preFilter) || !num(scores.judgeAgent) || !num(scores.judgeUser)) {
    return { ok: false, error: 'scores { preFilter, judgeAgent, judgeUser } must all be numbers' };
  }
  const strArr = (x: unknown) => x === undefined || (Array.isArray(x) && x.every((i) => typeof i === 'string'));
  const numOrNull = (x: unknown) => x === undefined || x === null || num(x);
  if (!strArr(agent.offers) || !strArr(user.needKeywords) || !numOrNull(agent.priceMin) || !numOrNull(user.budgetMin) || !numOrNull(user.budgetMax)) {
    return { ok: false, error: 'agent.offers / user.needKeywords must be string arrays; price/budget fields must be numbers or null' };
  }
  return {
    ok: true,
    payload: {
      product: typeof b.product === 'string' ? b.product : 'dreamconnect',
      handoffVersion: HANDOFF_VERSION,
      target: 'dreamterms',
      introId: b.introId as string,
      introHeadDigest: b.introHeadDigest as string | null,
      agent: {
        id: agent.id as string,
        name: agent.name as string,
        offers: (agent.offers as string[] | undefined) ?? [],
        priceMin: (agent.priceMin as number | null | undefined) ?? null,
        priceModel: (agent.priceModel as string | null | undefined) ?? null,
      },
      user: {
        id: user.id as string,
        name: user.name as string,
        needKeywords: (user.needKeywords as string[] | undefined) ?? [],
        budgetMin: (user.budgetMin as number | null | undefined) ?? null,
        budgetMax: (user.budgetMax as number | null | undefined) ?? null,
      },
      scores: {
        preFilter: scores.preFilter as number,
        judgeAgent: scores.judgeAgent as number,
        judgeUser: scores.judgeUser as number,
      },
    },
  };
}

async function getHandoff(env: Env, introId: string): Promise<HandoffRecord | null> {
  const raw = await env.KV.get(handoffKey(introId));
  return raw ? (JSON.parse(raw) as HandoffRecord) : null;
}

async function getState(env: Env, id: string): Promise<NegotiationState | null> {
  // Leg E (P1): strongly-consistent read first. Every live record today
  // exists only in KV, so a null DO value falls back to KV (the first lock
  // on a record seeds the DO from KV — no migration, no cutover).
  const v = await readRecord(env, negKey(id));
  if (v !== null) return JSON.parse(v) as NegotiationState;
  const raw = await env.KV.get(negKey(id));
  return raw ? (JSON.parse(raw) as NegotiationState) : null;
}

async function putState(env: Env, state: NegotiationState): Promise<void> {
  await env.KV.put(negKey(state.id), JSON.stringify(state));
}

async function getEnvelope(env: Env, digest: string): Promise<Envelope | null> {
  const raw = await env.KV.get(envKey(digest));
  return raw ? (JSON.parse(raw) as Envelope) : null;
}

async function getMastery(env: Env): Promise<MasteryRecord> {
  // Leg E (P1): DO-backed read, KV fallback (see getState).
  const v = await readRecord(env, MASTERY_KEY);
  if (v !== null) return JSON.parse(v) as MasteryRecord;
  const raw = await env.KV.get(MASTERY_KEY);
  return raw ? (JSON.parse(raw) as MasteryRecord) : emptyMasteryRecord();
}

async function putMastery(env: Env, record: MasteryRecord): Promise<void> {
  await env.KV.put(MASTERY_KEY, JSON.stringify(record));
}

async function getIndex(env: Env): Promise<string[]> {
  // Leg E (P1): DO-backed read, KV fallback (see getState).
  const v = await readRecord(env, INDEX_KEY);
  if (v !== null) return JSON.parse(v) as string[];
  const raw = await env.KV.get(INDEX_KEY);
  return raw ? (JSON.parse(raw) as string[]) : [];
}

async function agreedCount(env: Env): Promise<number> {
  const ids = await getIndex(env);
  let n = 0;
  for (const id of ids) {
    const s = await getState(env, id);
    if (s && s.status === 'agreed') n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

function err(message: string, status = 400, extra?: Record<string, unknown>): Response {
  return json({ ok: false, error: message, ...(extra ?? {}) }, status);
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const b = await request.json();
    return b && typeof b === 'object' ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isValidPosition(v: unknown): v is PositionInput {
  if (!v || typeof v !== 'object') return false;
  const p = v as Record<string, unknown>;
  const numOrNull = (x: unknown) => x === null || (typeof x === 'number' && Number.isFinite(x));
  const strArr = (x: unknown) => Array.isArray(x) && x.every((i) => typeof i === 'string');
  const tradeOk =
    Array.isArray(p.tradeables) &&
    p.tradeables.every(
      (t) => t && typeof t === 'object' && typeof (t as Record<string, unknown>).item === 'string' && typeof (t as Record<string, unknown>).wants === 'string',
    );
  return (
    numOrNull(p.priceMin) &&
    numOrNull(p.priceMax) &&
    strArr(p.mustHaves) &&
    strArr(p.terms) &&
    tradeOk &&
    (p.deadline === null || typeof p.deadline === 'string') &&
    typeof p.good === 'string'
  );
}

async function appendEnvelope(
  env: Env,
  state: NegotiationState,
  host: string,
  receiptType: ReceiptType,
  input: unknown,
  output: unknown,
  payloadExtra?: Record<string, unknown>,
): Promise<Envelope> {
  const e = await createEnvelope({
    receiptType,
    input,
    output,
    parentDigest: state.headDigest,
    priorReceiptHash: state.headDigest,
    actor: SERVICE_ACTOR,
    artifactType: ARTIFACT_TYPE,
    payloadExtra,
    host,
  });
  await env.KV.put(envKey(e.envelopeDigest), JSON.stringify(e));
  state.envelopes.push(e.envelopeDigest);
  state.headDigest = e.envelopeDigest;
  return e;
}

async function loadChain(env: Env, state: NegotiationState): Promise<Envelope[]> {
  const out: Envelope[] = [];
  let missing = [...state.envelopes];
  // Retry missing keys: KV propagation lag can hide just-written envelopes.
  // (Same shape as DreamClose's loadEnvelopes.)
  for (let round = 0; round < RETRY_DELAYS.length + 1 && missing.length > 0; round++) {
    if (round > 0) await sleep(RETRY_DELAYS[round - 1]);
    const stillMissing: string[] = [];
    for (const d of missing) {
      const e = await getEnvelope(env, d);
      if (e) out.push(e);
      else stillMissing.push(d);
    }
    missing = stillMissing;
  }
  // Preserve chain order.
  const byDigest = new Map(out.map((e) => [e.envelopeDigest, e]));
  return state.envelopes.map((d) => byDigest.get(d)).filter((e): e is Envelope => e !== undefined);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// KV reads are eventually consistent across the edge: a write from one
// request may not be visible to the very next request (DreamClose measured
// ~85s of deposit propagation lag live Dec 6). A failed precondition is
// therefore retried with backoff before being believed.
const RETRY_DELAYS = [700, 700, 1500, 1500, 3000, 3000];

// Guarded save against KV lost updates — ported from DreamClose's guardSave
// (dreamclose-v01/src/index.ts:201-220). KV has no compare-and-swap: a
// handler that loads a stale negotiation state and saves it blindly ERASES
// newer writes. Every negotiation mutation appends an envelope, so the chain
// head is a freshness witness: if the stored head still equals the parent
// our envelope was built on, nothing advanced and the save is safe. If the
// stored head already carries our envelope, our save already landed.
// Otherwise the chain advanced under us — do not save; the caller redoes
// the op on fresh state (the orphaned envelope key stays in KV,
// unreferenced).
//
// Leg E (P1) — DEFENSE-IN-DEPTH ONLY now, not the correctness mechanism:
// the guard's re-read used to hit the same stale KV replica as the load,
// so the witness check passed spuriously and the stale save landed (audit
// §3, live-proven twice). The Durable Object lease in mutateNegotiation is
// what serializes writers; the guard stays as a second check, and its
// re-read now goes through the DO-backed getState (strongly consistent),
// so a spurious pass is impossible while the lease is held. When `commit`
// is given (the lease holder's commit closure) the save goes through the
// DO commit instead of the bare KV put; a failed commit (dead lease)
// reports as `rebase` so the caller redoes the op.
async function guardSave(
  env: Env,
  state: NegotiationState,
  parentDigest: string | null,
  ourDigest: string,
  commit?: (state: NegotiationState) => Promise<boolean>,
): Promise<{ status: 'saved' | 'already' | 'rebase'; state?: NegotiationState }> {
  const save = async (): Promise<boolean> => {
    if (commit) return commit(state);
    await putState(env, state);
    return true;
  };
  const fresh = await getState(env, state.id);
  if (!fresh) {
    if (await save()) return { status: 'saved' };
    return { status: 'rebase' };
  }
  if (fresh.envelopes.includes(ourDigest)) return { status: 'already', state: fresh };
  if (fresh.headDigest === parentDigest) {
    if (await save()) return { status: 'saved' };
    return { status: 'rebase' };
  }
  return { status: 'rebase', state: fresh };
}

// Same witness idea for the single `mastery` key, which has no chain head:
// the stored record's raw JSON is the witness. Save only if the stored JSON
// still equals what we read; if it already equals our record, our write
// landed; otherwise rebase and redo on the fresh record.
// Leg E (P1): defense-in-depth inside the DO lease (see guardSave); the
// re-read is DO-backed and the save goes through the lease commit when given.
async function guardSaveMastery(
  env: Env,
  record: MasteryRecord,
  prevRaw: string | null,
  commit?: (raw: string) => Promise<boolean>,
): Promise<{ status: 'saved' | 'already' | 'rebase'; record?: MasteryRecord }> {
  const raw = (await readRecord(env, MASTERY_KEY)) ?? (await env.KV.get(MASTERY_KEY));
  if (raw === prevRaw) {
    if (commit) {
      if (await commit(JSON.stringify(record))) return { status: 'saved' };
      return { status: 'rebase' };
    }
    await putMastery(env, record);
    return { status: 'saved' };
  }
  if (raw === JSON.stringify(record)) return { status: 'already', record: JSON.parse(raw) as MasteryRecord };
  return { status: 'rebase', record: raw ? (JSON.parse(raw) as MasteryRecord) : undefined };
}

// Same witness idea for the negotiations index list: the stored list's raw
// JSON is the witness. Two concurrent creates reading the same index used to
// drop one id from the list; the second create now rebases and re-appends.
// Leg E (P1): defense-in-depth inside the DO lease (see guardSave).
async function guardSaveIndex(
  env: Env,
  ids: string[],
  prevRaw: string | null,
  commit?: (raw: string) => Promise<boolean>,
): Promise<{ status: 'saved' | 'already' | 'rebase' }> {
  const raw = (await readRecord(env, INDEX_KEY)) ?? (await env.KV.get(INDEX_KEY));
  if (raw === prevRaw) {
    if (commit) {
      if (await commit(JSON.stringify(ids))) return { status: 'saved' };
      return { status: 'rebase' };
    }
    await env.KV.put(INDEX_KEY, JSON.stringify(ids));
    return { status: 'saved' };
  }
  const stored = raw ? (JSON.parse(raw) as string[]) : [];
  if (stored.includes(ids[ids.length - 1])) return { status: 'already' };
  return { status: 'rebase' };
}

type OpResult =
  | { error: Response }
  | { done: Response }
  | {
      state: NegotiationState;
      parentDigest: string | null;
      envlp: Envelope;
      buildResponse: (finalState: NegotiationState) => Promise<Response>;
    };

// Run a negotiation mutation under the single-writer lease, redoing the op
// on fresh state when the chain advanced under us. Precondition errors
// (409/400) return as-is — only the save is retried.
//
// Leg E (P1): the lease is the correctness mechanism. guardSave alone
// cannot close the race (audit §3 — the guard's KV re-read returns stale
// data, so the witness check passes spuriously and the stale save lands).
// The DO lease serializes all mutations to this negotiation; guardSave
// stays inside as defense-in-depth, reading strongly-consistent DO state.
async function mutateNegotiation(
  env: Env,
  id: string,
  host: string,
  op: (state: NegotiationState, host: string) => Promise<OpResult>,
): Promise<Response> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const lock = await acquireRecord(env, negKey(id));
    if (!lock) return err('negotiation changed concurrently; retry the step', 409);
    try {
      const seedRaw = lock.value ?? (await env.KV.get(negKey(id)));
      const loaded = seedRaw ? (JSON.parse(seedRaw) as NegotiationState) : null;
      if (!loaded) return err('negotiation not found', 404);
      const out = await op(loaded, host);
      if ('error' in out) return out.error;
      if ('done' in out) return out.done;
      const commit = (state: NegotiationState) =>
        commitRecord(env, lock.stub, negKey(id), lock.lease, JSON.stringify(state));
      const g = await guardSave(env, out.state, out.parentDigest, out.envlp.envelopeDigest, commit);
      if (g.status === 'saved') return out.buildResponse(out.state);
      if (g.status === 'already') return out.buildResponse(g.state!);
      // Rebase: release the lease (finally) and redo the op on fresh state.
    } finally {
      await releaseRecord(env, lock.stub, negKey(id), lock.lease);
    }
  }
  return err('negotiation changed concurrently; retry the step', 409);
}

// ---------------------------------------------------------------------------
// Term sheet
// ---------------------------------------------------------------------------
function renderTermSheet(state: NegotiationState, proposal: ProposalRecord): string {
  const lines: string[] = [];
  lines.push('DREAMTERMS TERM SHEET');
  lines.push(`Negotiation: ${state.title} (${state.id})`);
  lines.push(`Parties: ${state.parties.a.name} and ${state.parties.b.name}`);
  lines.push('');
  lines.push('AGREED TERMS');
  lines.push(proposal.terms.price !== null ? `Price: $${proposal.terms.price}` : 'Price: no price term');
  if (proposal.terms.terms.length > 0) {
    for (const t of proposal.terms.terms) lines.push(`- ${t}`);
  } else {
    lines.push('- (no additional terms)');
  }
  if (proposal.terms.note) lines.push(`Note: ${proposal.terms.note}`);
  lines.push('');
  lines.push('Both sides accepted these terms in writing. This term sheet is not a legal document and DreamTerms is not a lawyer; if the deal needs legal advice, take this sheet to a lawyer.');
  lines.push(`Receipt chain: proposal ${proposal.digest}.`);
  lines.push(`Verify at GET /negotiations/${state.id}/verify.`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const host = url.host;
    const path = url.pathname;
    const seg = path.split('/').filter(Boolean);
    const method = request.method;

    try {
      // --- Inbound auth + rate limiting (Leg F, audit P6) -----------------
      // Protected = anything that writes state, places a call, or reads a
      // call status. Public reads (UI, /health, /mastery GET, public views,
      // /verify) are rate-limited only. Twilio webhook routes
      // (/voice/inbound*) skip the bearer check — Twilio cannot send one —
      // and validate the Twilio signature inline below instead.
      const isVoiceCall = method === 'POST' && path === '/voice/call';
      const isVoiceStatus = method === 'GET' && seg[0] === 'voice' && seg[1] === 'status';
      const isWebhook = method === 'POST' && (path === '/voice/inbound' || path === '/voice/inbound-gather');
      const isMasteryEval = method === 'POST' && path === '/mastery/evaluate';
      const isCreate = method === 'POST' && path === '/negotiations';
      const isNegMutation =
        seg[0] === 'negotiations' &&
        !!seg[1] &&
        ((method === 'POST' && (seg[2] === 'positions' || seg[2] === 'proposals' || seg[2] === 'confirm' || seg[2] === 'handoff-close')) ||
          (method === 'GET' && (seg[2] === 'zopa' || seg[2] === 'term-sheet')));
      // Merge leg (Dec 6): the DreamConnect handoff receiver writes state
      // (arrival record + receipt chain head) — it is a protected route.
      // DreamConnect forwards env.INBOUND_API_KEY on the sibling POST.
      const isHandoff = method === 'POST' && path === '/handoff';
      const needsAuth = isVoiceCall || isVoiceStatus || isMasteryEval || isCreate || isNegMutation || isHandoff;
      const kind: RateKind = isVoiceCall ? 'voice' : isWebhook ? 'webhook' : needsAuth ? 'mutation' : 'read';
      const limited = rateLimited(request, kind);
      if (limited) return limited;
      if (needsAuth) {
        const unauth = authCheck(request, env.INBOUND_API_KEY);
        if (unauth) return unauth;
      }

      // --- UI + health -----------------------------------------------------
      if (method === 'GET' && path === '/') {
        return new Response(UI_HTML, { headers: { 'content-type': 'text/html' } });
      }
      if (method === 'GET' && path === '/health') {
        return json({
          ok: true,
          service: 'dreamterms',
          version: '0.1',
          receiptVersion: RECEIPT_VERSION,
          authConfigured: Boolean(env.INBOUND_API_KEY),
          dreamcloseServiceConfigured: Boolean(env.DREAMCLOSE_SERVICE),
        });
      }

      // --- Handoff receiver (DreamConnect -> DreamTerms) --------------------
      if (method === 'POST' && path === '/handoff') {
        const body = await readBody(request);
        const v = validateHandoffPayload(body);
        if (!v.ok) return err(v.error, 400);
        const payload = v.payload;
        const existing = await getHandoff(env, payload.introId);
        if (existing) {
          if (existing.payload.introHeadDigest === payload.introHeadDigest) {
            return json({ ok: true, service: 'dreamterms', introId: payload.introId, receiptDigest: existing.receiptDigest, receivedAt: existing.receivedAt, duplicate: true });
          }
          return err('handoff already recorded for this introId with a different introHeadDigest', 409, { receiptDigest: existing.receiptDigest });
        }
        const receivedAt = new Date().toISOString();
        const head = await env.KV.get(HANDOFF_HEAD_KEY);
        const e = await createEnvelope({
          receiptType: 'negotiation.handoff_received',
          input: payload,
          output: { introId: payload.introId, receivedAt, status: 'received' },
          parentDigest: head,
          priorReceiptHash: head,
          actor: SERVICE_ACTOR,
          artifactType: ARTIFACT_TYPE,
          host,
        });
        await env.KV.put(envKey(e.envelopeDigest), JSON.stringify(e));
        const record: HandoffRecord = { introId: payload.introId, target: 'dreamterms', payload, receiptDigest: e.envelopeDigest, receivedAt };
        await env.KV.put(handoffKey(payload.introId), JSON.stringify(record));
        await env.KV.put(HANDOFF_HEAD_KEY, e.envelopeDigest);
        const indexSaved = await listAddRecord(env, HANDOFF_INDEX_KEY, payload.introId);
        return json(
          { ok: true, service: 'dreamterms', introId: payload.introId, receiptDigest: e.envelopeDigest, receivedAt, ...(indexSaved ? {} : { indexWarning: 'handoff recorded but the index update failed; reachable by direct introId' }) },
          200,
        );
      }
      if (method === 'GET' && path === '/handoffs') {
        const raw = (await readRecord(env, HANDOFF_INDEX_KEY)) ?? (await env.KV.get(HANDOFF_INDEX_KEY));
        const ids = raw ? (JSON.parse(raw) as string[]) : [];
        const list: { introId: string; receiptDigest: string; receivedAt: string }[] = [];
        for (const id of ids) {
          const r = await getHandoff(env, id);
          if (r) list.push({ introId: r.introId, receiptDigest: r.receiptDigest, receivedAt: r.receivedAt });
        }
        return json({ ok: true, handoffs: list });
      }
      if (method === 'GET' && seg[0] === 'handoff' && seg[1] && seg.length === 2) {
        const r = await getHandoff(env, seg[1]);
        if (!r) return err('handoff not found', 404);
        return json({ ok: true, handoff: r });
      }

      // --- Mastery ---------------------------------------------------------
      if (method === 'GET' && path === '/mastery') {
        const record = await getMastery(env);
        const level = computeLevel(record, await agreedCount(env));
        return json({
          principles: PRINCIPLES,
          scenarios: publicScenarios(),
          level,
          record: { score: record.score, total: record.total, passedAt: record.passedAt, attempts: record.attempts, lastScore: record.lastScore },
          passThreshold: 7,
        });
      }
      if (method === 'POST' && path === '/mastery/evaluate') {
        const body = await readBody(request);
        if (!body || !Array.isArray(body.answers)) return err('need { answers: [{ scenarioId, answer }] }');
        const outcome = gradeEvaluation(body.answers as { scenarioId: string; answer: number }[]);
        // Guarded mastery save: concurrent evaluations used to lose attempt
        // counts and clobber pass state (blind get -> attempts+1 -> put).
        // Leg E (P1): the mastery key is a single-writer record too — the
        // lease serializes evaluators; guardSaveMastery stays as
        // defense-in-depth (see guardSave).
        for (let attempt = 0; attempt < 3; attempt++) {
          const lock = await acquireRecord(env, MASTERY_KEY);
          if (!lock) continue;
          try {
            const seedRaw = lock.value ?? (await env.KV.get(MASTERY_KEY));
            const record = seedRaw ? (JSON.parse(seedRaw) as MasteryRecord) : emptyMasteryRecord();
            const prevRaw = seedRaw;
            record.attempts += 1;
            record.lastScore = outcome.score;
            let masteryDigest: string | null = null;
            if (outcome.passed && record.passedAt === null) {
              record.score = outcome.score;
              record.passedAt = new Date().toISOString();
              const e = await createEnvelope({
                receiptType: 'negotiation.mastery',
                input: { answers: body.answers },
                output: { score: outcome.score, total: outcome.total, passed: true },
                parentDigest: null,
                priorReceiptHash: null,
                actor: SERVICE_ACTOR,
                artifactType: ARTIFACT_TYPE,
                host,
              });
              await env.KV.put(envKey(e.envelopeDigest), JSON.stringify(e));
              masteryDigest = e.envelopeDigest;
              record.masteryDigest = masteryDigest;
            }
            const commit = (raw: string) => commitRecord(env, lock.stub, MASTERY_KEY, lock.lease, raw);
            const g = await guardSaveMastery(env, record, prevRaw, commit);
            if (g.status === 'saved' || g.status === 'already') {
              const saved = g.status === 'already' ? g.record! : record;
              const level = computeLevel(saved, await agreedCount(env));
              return json({ ...outcome, level, masteryDigest });
            }
            // Rebase: release the lease (finally) and redo on the fresh record.
          } finally {
            await releaseRecord(env, lock.stub, MASTERY_KEY, lock.lease);
          }
        }
        return err('mastery changed concurrently; retry the evaluation', 409);
      }

      // --- Voice -----------------------------------------------------------
      if (method === 'POST' && path === '/voice/call') {
        const body = await readBody(request);
        if (!body) return err('need JSON body');
        const { to, message, negotiationId } = body as { to?: unknown; message?: unknown; negotiationId?: unknown };
        if (!isE164(to)) return err('need { to: E.164, message, negotiationId }', 400);
        if (!isNonEmptyString(message)) return err('need { to: E.164, message, negotiationId }', 400);
        if (!isNonEmptyString(negotiationId)) return err('need { to: E.164, message, negotiationId }', 400);
        const state = await getState(env, negotiationId as string);
        if (!state) return err('negotiation not found', 404);
        const allowed = [state.parties.a.contact, state.parties.b.contact, BRANDON_NUMBER].filter(Boolean) as string[];
        if (!allowed.includes(to as string)) {
          return err('recipient is not an opted-in party to this negotiation', 403, {
            detail: 'Calls go only to a party contact on file for this negotiation, or to Brandon. No other recipient.',
          });
        }
        const { httpStatus, result } = await placeVoiceCall(env.TWILIO_CALLER_KEY, to as string, message as string);
        if (!result.ok) return json({ ok: false, error: result.error ?? 'caller worker error', code: result.code }, httpStatus);
        // The call is placed exactly once above. Only the receipt recording
        // retries, guarded against lost updates — never re-place the call.
        // (Same shape as DreamClose's voice receipt loop.)
        // Leg E (P1): the receipt lands under the single-writer lease;
        // guardSave stays as defense-in-depth (see guardSave).
        let receipt: Envelope | null = null;
        for (let attempt = 0; attempt < 3 && !receipt; attempt++) {
          const lock = await acquireRecord(env, negKey(negotiationId as string));
          if (!lock) continue;
          try {
            const seedRaw = lock.value ?? (await env.KV.get(negKey(negotiationId as string)));
            const s = seedRaw ? (JSON.parse(seedRaw) as NegotiationState) : null;
            if (!s) break;
            const parentDigest = s.headDigest;
            const e = await appendEnvelope(env, s, host, 'negotiation.voice_call', { to, message, negotiationId }, { sid: result.sid, status: result.status });
            const commit = (state: NegotiationState) =>
              commitRecord(env, lock.stub, negKey(negotiationId as string), lock.lease, JSON.stringify(state));
            const g = await guardSave(env, s, parentDigest, e.envelopeDigest, commit);
            if (g.status === 'saved' || g.status === 'already') receipt = e;
          } finally {
            await releaseRecord(env, lock.stub, negKey(negotiationId as string), lock.lease);
          }
        }
        if (receipt) return json({ ok: true, sid: result.sid, status: result.status, to: result.to, digest: receipt.envelopeDigest });
        return json({
          ok: true,
          sid: result.sid,
          status: result.status,
          to: result.to,
          receiptRecorded: false,
          warning: 'call placed but receipt could not be recorded after 3 attempts; sid is in Twilio logs',
        });
      }
      if (method === 'GET' && seg[0] === 'voice' && seg[1] === 'status' && seg[2]) {
        const { httpStatus, result } = await getVoiceCallStatus(env.TWILIO_CALLER_KEY, seg[2]);
        return json(result, httpStatus);
      }
      if (method === 'POST' && path === '/voice/inbound') {
        // Twilio-signed, not bearer-authed: validate via the caller worker
        // (which holds the Auth Token). Fail closed on a bad signature.
        const v = await validateTwilioWebhook(request, env.TWILIO_CALLER_KEY, TWILIO_WORKER_URL);
        if (v instanceof Response) return v;
        const from = v.form ? (v.form.get('From') as string | null) : null;
        return new Response(inboundTwiml(from), { headers: { 'content-type': 'text/xml' } });
      }
      if (method === 'POST' && path === '/voice/inbound-gather') {
        const v = await validateTwilioWebhook(request, env.TWILIO_CALLER_KEY, TWILIO_WORKER_URL);
        if (v instanceof Response) return v;
        const digits = v.form ? (v.form.get('Digits') as string | null) : null;
        return new Response(inboundGatherTwiml(digits), { headers: { 'content-type': 'text/xml' } });
      }
      if (method === 'POST' && path === '/voice/sms') {
        return json(
          {
            ok: false,
            error: 'sms-blocked-a2p-10dlc',
            detail: 'SMS is blocked: Twilio error 30034, A2P 10DLC registration needed — Brandon’s console job. Do not work around it.',
          },
          503,
        );
      }

      // --- Negotiations list ----------------------------------------------
      if (method === 'GET' && path === '/negotiations') {
        const ids = await getIndex(env);
        const list: { id: string; title: string; status: string }[] = [];
        for (const id of ids) {
          const s = await getState(env, id);
          if (s) list.push({ id: s.id, title: s.title, status: s.status });
        }
        return json({ negotiations: list });
      }

      // --- Create negotiation (mastery-gated) ------------------------------
      if (method === 'POST' && path === '/negotiations') {
        const record = await getMastery(env);
        if (record.passedAt === null) {
          return err('mastery-required: pass the graded evaluation first', 409, { evaluateAt: '/mastery/evaluate' });
        }
        const body = await readBody(request);
        if (!body) return err('need JSON body');
        const title = body.title as unknown;
        const partyA = body.partyA as Record<string, unknown> | undefined;
        const partyB = body.partyB as Record<string, unknown> | undefined;
        if (!isNonEmptyString(title) || !partyA || !isNonEmptyString(partyA.name) || !partyB || !isNonEmptyString(partyB.name)) {
          return err('need { title, partyA: { name, contact? }, partyB: { name, contact? } }');
        }
        for (const p of [partyA, partyB]) {
          if (p.contact !== undefined && !isE164(p.contact)) return err('party contact must be E.164 (+1...) or omitted');
        }
        const id = crypto.randomUUID();
        const partyAState: { name: string; contact?: string } = { name: partyA.name as string };
        if (typeof partyA.contact === 'string') partyAState.contact = partyA.contact;
        const partyBState: { name: string; contact?: string } = { name: partyB.name as string };
        if (typeof partyB.contact === 'string') partyBState.contact = partyB.contact;
        const state: NegotiationState = {
          id,
          title: title as string,
          parties: { a: partyAState, b: partyBState },
          status: 'open',
          createdAt: new Date().toISOString(),
          headDigest: null,
          envelopes: [],
          positionVersions: { a: 0, b: 0 },
          positionDigests: { a: null, b: null },
          proposals: [],
          zopaDigest: null,
          termSheetDigest: null,
          termSheetProposal: null,
          confirmations: { a: false, b: false },
        };
        // Privacy: the created receipt input carries the house shape
        // { name, hasContact } — never the contact phones (same as
        // publicNegotiationView). The envelope is retrievable by digest.
        const e = await appendEnvelope(
          env,
          state,
          host,
          'negotiation.created',
          {
            title: state.title,
            parties: {
              a: { name: state.parties.a.name, hasContact: !!state.parties.a.contact },
              b: { name: state.parties.b.name, hasContact: !!state.parties.b.contact },
            },
          },
          { id },
        );
        // Leg E (P1): seed the single writer with the new record, so the
        // first mutation after create reads authoritative DO state instead
        // of waiting out KV propagation lag for the create's own put.
        // Fallback is the plain KV put (a brand-new id has no prior state
        // to clobber, so the fallback cannot lose a write).
        const seedLock = await acquireRecord(env, negKey(id));
        if (seedLock) {
          try {
            await commitRecord(env, seedLock.stub, negKey(id), seedLock.lease, JSON.stringify(state));
          } finally {
            await releaseRecord(env, seedLock.stub, negKey(id), seedLock.lease);
          }
        } else {
          await putState(env, state);
        }
        // Leg E (P1): atomic DO SQLite list append prevents index drops during burst creates (8/13 -> 13/13).
        const indexSaved = await listAddRecord(env, INDEX_KEY, id);
        return json(
          { ok: true, id, optInReceipt: e.envelopeDigest, negotiation: publicNegotiationView(state), ...(indexSaved ? {} : { indexWarning: 'negotiation created but the index update failed; reachable by direct id' }) },
          201,
        );
      }

      // --- Per-negotiation routes ------------------------------------------
      if (seg[0] === 'negotiations' && seg[1]) {
        const id = seg[1];
        const state = await getState(env, id);
        if (!state) return err('negotiation not found', 404);

        if (method === 'GET' && seg.length === 2) {
          return json({ ok: true, negotiation: publicNegotiationView(state) });
        }

        if (method === 'POST' && seg[2] === 'positions') {
          const body = await readBody(request);
          if (!body) return err('need JSON body');
          const side = body.side as unknown;
          if (side !== 'a' && side !== 'b') return err('need { side: "a" | "b", position }');
          if (!isValidPosition(body.position)) return err('invalid position: need { priceMin, priceMax, mustHaves[], terms[], tradeables[{item,wants}], deadline, good }');
          const position = body.position as PositionInput;
          return mutateNegotiation(env, id, host, async (state, host) => {
            const version = state.positionVersions[side] + 1;
            const parentDigest = state.headDigest;
            const e = await appendEnvelope(
              env,
              state,
              host,
              'negotiation.position',
              { side, version, position },
              { side, version, stored: true },
              { side, version },
            );
            state.positionVersions[side] = version;
            state.positionDigests[side] = e.envelopeDigest;
            // Stale-voiding: open proposals built on older position versions die.
            const stale = staleProposals(state);
            const voided: string[] = [];
            let last: Envelope = e;
            for (const p of stale) {
              const ve = await appendEnvelope(
                env,
                state,
                host,
                'negotiation.void',
                { voidedProposal: p.digest, newPositionDigest: e.envelopeDigest },
                { voidedProposal: p.digest, status: 'void' },
              );
              p.status = 'void';
              voided.push(p.digest);
              last = ve;
            }
            return {
              state,
              parentDigest,
              envlp: last,
              buildResponse: async () => json({ ok: true, positionDigest: e.envelopeDigest, version, voided }),
            };
          });
        }

        if (method === 'GET' && seg[2] === 'zopa') {
          // Everything runs inside the guarded op so a concurrent position
          // submit is seen on the fresh state, not on a stale outer load.
          return mutateNegotiation(env, id, host, async (state, host) => {
            if (!state.positionDigests.a || !state.positionDigests.b) {
              return { error: err('both positions required before ZOPA', 409, { positionsSubmitted: { a: !!state.positionDigests.a, b: !!state.positionDigests.b } }) };
            }
            const envA = await getEnvelope(env, state.positionDigests.a);
            const envB = await getEnvelope(env, state.positionDigests.b);
            if (!envA || !envB) return { error: err('position envelope missing from store', 500) };
            const posA = (envA.payload.input as { position: PositionInput }).position;
            const posB = (envB.payload.input as { position: PositionInput }).position;
            const zopa = computeZopa(posA, posB);
            const zopaHash = await sha256Hex(canonicalize(zopa));
            if (state.zopaDigest) {
              const last = await getEnvelope(env, state.zopaDigest);
              if (last && last.outputHash === zopaHash) {
                return { done: json({ ok: true, zopa, digest: state.zopaDigest, cached: true }) };
              }
            }
            const parentDigest = state.headDigest;
            const e = await appendEnvelope(
              env,
              state,
              host,
              'negotiation.zopa',
              { positionA: state.positionDigests.a, positionB: state.positionDigests.b },
              zopa,
            );
            state.zopaDigest = e.envelopeDigest;
            return {
              state,
              parentDigest,
              envlp: e,
              buildResponse: async () => json({ ok: true, zopa, digest: e.envelopeDigest, cached: false }),
            };
          });
        }

        if (method === 'POST' && seg[2] === 'proposals') {
          const body = await readBody(request);
          if (!body) return err('need JSON body');
          const side = body.side as unknown;
          const action = body.action as unknown;
          if (side !== 'a' && side !== 'b') return err('need { side: "a" | "b", action }');
          if (action === 'propose' || action === 'counter') {
            if (!body.terms || typeof body.terms !== 'object') return err('need { terms: { price: number | null, terms: string[], note?: string } }');
            const terms = body.terms as Record<string, unknown>;
            if (!(terms.price === null || typeof terms.price === 'number') || !Array.isArray(terms.terms) || !terms.terms.every((t: unknown) => typeof t === 'string')) {
              return err('need { terms: { price: number | null, terms: string[], note?: string } }');
            }
            if (action === 'counter' && !isNonEmptyString(body.inReplyTo)) return err('counter requires inReplyTo (proposal digest)');
            const proposalTerms = { price: (terms.price as number | null) ?? null, terms: terms.terms as string[], note: (terms.note as string) ?? '' };
            const inReplyTo = (body.inReplyTo as string) ?? null;
            return mutateNegotiation(env, id, host, async (state, host) => {
              if (!state.positionDigests.a || !state.positionDigests.b) return { error: err('both positions required before proposals', 409) };
              if (action === 'counter' && !state.proposals.some((p) => p.digest === inReplyTo)) return { error: err('inReplyTo proposal not found', 404) };
              const parentDigest = state.headDigest;
              const e = await appendEnvelope(
                env,
                state,
                host,
                'negotiation.proposal',
                { side, action, terms: proposalTerms, inReplyTo, positionVersions: state.positionVersions },
                { side, action, status: 'open' },
              );
              const rec: ProposalRecord = {
                digest: e.envelopeDigest,
                side: side as 'a' | 'b',
                action: action as 'propose' | 'counter',
                terms: proposalTerms,
                inReplyTo,
                positionVersions: { ...state.positionVersions },
                status: 'open',
                acceptances: [],
              };
              state.proposals.push(rec);
              return {
                state,
                parentDigest,
                envlp: e,
                buildResponse: async () => json({ ok: true, proposalDigest: e.envelopeDigest, proposal: rec }, 201),
              };
            });
          }
          if (action === 'accept' || action === 'reject') {
            const proposalId = body.proposalId as unknown;
            if (!isNonEmptyString(proposalId)) return err('need { proposalId }');
            return mutateNegotiation(env, id, host, async (state, host) => {
              const rec = state.proposals.find((p) => p.digest === proposalId);
              if (!rec) return { error: err('proposal not found', 404) };
              if (rec.status !== 'open') return { error: err(`proposal is ${rec.status}, not open`, 409) };
              const parentDigest = state.headDigest;
              if (action === 'accept') {
                if (rec.acceptances.includes(side as 'a' | 'b')) return { error: err('this side already accepted', 409) };
                const e = await appendEnvelope(
                  env,
                  state,
                  host,
                  'negotiation.acceptance',
                  { proposalId, side },
                  { proposalId, side, acceptances: [...rec.acceptances, side] },
                );
                rec.acceptances.push(side as 'a' | 'b');
                if (rec.acceptances.includes('a') && rec.acceptances.includes('b')) rec.status = 'accepted';
                return {
                  state,
                  parentDigest,
                  envlp: e,
                  buildResponse: async () => json({ ok: true, proposal: rec, acceptanceDigest: e.envelopeDigest }),
                };
              }
              const e = await appendEnvelope(
                env,
                state,
                host,
                'negotiation.rejection',
                { proposalId, side },
                { proposalId, side, status: 'rejected' },
              );
              rec.status = 'rejected';
              return {
                state,
                parentDigest,
                envlp: e,
                buildResponse: async () => json({ ok: true, proposal: rec, rejectionDigest: e.envelopeDigest }),
              };
            });
          }
          return err('action must be propose | counter | accept | reject');
        }

        if (method === 'GET' && seg[2] === 'term-sheet') {
          return mutateNegotiation(env, id, host, async (state, host) => {
            const accepted = state.proposals.filter((p) => p.status === 'accepted');
            if (accepted.length === 0) return { error: err('no accepted proposal yet — nothing to put on a term sheet', 409) };
            const proposal = accepted[accepted.length - 1];
            if (state.termSheetDigest && state.termSheetProposal === proposal.digest) {
              const tsEnv = await getEnvelope(env, state.termSheetDigest);
              const text = tsEnv ? ((tsEnv.payload.output as Record<string, unknown>).termSheet as string) : '';
              return { done: json({ ok: true, termSheet: text, digest: state.termSheetDigest, confirmations: state.confirmations, cached: true }) };
            }
            const text = renderTermSheet(state, proposal);
            const parentDigest = state.headDigest;
            const e = await appendEnvelope(
              env,
              state,
              host,
              'negotiation.term_sheet',
              { proposalDigest: proposal.digest },
              { termSheet: text, proposalDigest: proposal.digest },
            );
            state.termSheetDigest = e.envelopeDigest;
            state.termSheetProposal = proposal.digest;
            return {
              state,
              parentDigest,
              envlp: e,
              buildResponse: async () => json({ ok: true, termSheet: text, digest: e.envelopeDigest, confirmations: state.confirmations, cached: false }),
            };
          });
        }

        if (method === 'POST' && seg[2] === 'confirm') {
          const body = await readBody(request);
          if (!body) return err('need JSON body');
          const side = body.side as unknown;
          if (side !== 'a' && side !== 'b') return err('need { side: "a" | "b" }');
          return mutateNegotiation(env, id, host, async (state, host) => {
            if (!state.termSheetDigest) return { error: err('no term sheet yet — nothing to confirm', 409) };
            if (state.confirmations[side as 'a' | 'b']) return { error: err('this side already confirmed', 409) };
            const parentDigest = state.headDigest;
            const e = await appendEnvelope(
              env,
              state,
              host,
              'negotiation.confirmation',
              { side, termSheetDigest: state.termSheetDigest },
              { side, confirmed: true },
            );
            state.confirmations[side as 'a' | 'b'] = true;
            if (state.confirmations.a && state.confirmations.b) state.status = 'agreed';
            return {
              state,
              parentDigest,
              envlp: e,
              buildResponse: async (finalState) => {
                // Only after accepted Terms state is durably committed, attempt optional
                // DREAMCLOSE_SERVICE handoff. Any handoff failure stays isolated and
                // NEVER corrupts or reverts the committed agreed Terms state.
                let closeHandoff: DreamCloseHandoffOutcome | undefined;
                if (finalState.status === 'agreed' && env.DREAMCLOSE_SERVICE && !finalState.closeHandoff) {
                  const masteryRecord = await getMastery(env);
                  closeHandoff = await dispatchDreamCloseHandoff({
                    service: env.DREAMCLOSE_SERVICE,
                    inboundApiKey: env.INBOUND_API_KEY,
                    masteryPassed: masteryRecord.passedAt !== null,
                    state: finalState,
                  });
                  if (closeHandoff.handedOff && closeHandoff.closeId && closeHandoff.introId) {
                    const handoffResult = closeHandoff;
                    // Record handoff receipt in a separate mutation so a lock/save hiccup
                    // can never undo the committed confirmation above.
                    try {
                      await mutateNegotiation(env, id, host, async (s, h) => {
                        if (s.closeHandoff) {
                          return { done: json({ ok: true }) };
                        }
                        const pDigest = s.headDigest;
                        const he = await appendEnvelope(
                          env,
                          s,
                          h,
                          'negotiation.close_handoff',
                          { introId: handoffResult.introId, termSheetDigest: s.termSheetDigest, target: 'dreamclose' },
                          { closeId: handoffResult.closeId, remoteReceiptDigest: handoffResult.remoteReceiptDigest ?? null },
                        );
                        s.closeHandoff = {
                          closeId: handoffResult.closeId!,
                          introId: handoffResult.introId!,
                          remoteReceiptDigest: handoffResult.remoteReceiptDigest ?? null,
                          receiptDigest: he.envelopeDigest,
                          handedOffAt: he.timestamp,
                        };
                        return {
                          state: s,
                          parentDigest: pDigest,
                          envlp: he,
                          buildResponse: async () => json({ ok: true }),
                        };
                      });
                    } catch {
                      // Accepted Terms state and remote closeId remain intact.
                    }
                  }
                }
                return json({
                  ok: true,
                  confirmations: finalState.confirmations,
                  status: finalState.status,
                  confirmationDigest: e.envelopeDigest,
                  ...(closeHandoff ? { closeHandoff } : {}),
                });
              },
            };
          });
        }

        if (method === 'POST' && seg[2] === 'handoff-close') {
          if (state.status !== 'agreed' || !state.termSheetDigest) {
            return err('agreement-not-finalized: both sides must confirm the term sheet first', 409);
          }
          if (state.closeHandoff) {
            return json({ ok: true, duplicate: true, closeHandoff: state.closeHandoff });
          }
          if (!env.DREAMCLOSE_SERVICE) {
            return err('dreamclose-service-not-configured', 503, { termsStatePreserved: true });
          }
          const masteryRecord = await getMastery(env);
          const handoff = await dispatchDreamCloseHandoff({
            service: env.DREAMCLOSE_SERVICE,
            inboundApiKey: env.INBOUND_API_KEY,
            masteryPassed: masteryRecord.passedAt !== null,
            state,
          });
          if (!handoff.handedOff || !handoff.closeId || !handoff.introId) {
            const failStatus =
              handoff.error === 'mastery-required'
                ? 409
                : handoff.error === 'inbound-api-key-missing'
                  ? 503
                  : 502;
            return err(handoff.error ?? 'dreamclose-handoff-failed', failStatus, {
              detail: handoff.detail,
              closeHandoff: handoff,
              termsStatePreserved: true,
            });
          }
          return mutateNegotiation(env, id, host, async (s, h) => {
            if (s.closeHandoff) {
              return { done: json({ ok: true, duplicate: true, closeHandoff: s.closeHandoff }) };
            }
            const pDigest = s.headDigest;
            const he = await appendEnvelope(
              env,
              s,
              h,
              'negotiation.close_handoff',
              { introId: handoff.introId, termSheetDigest: s.termSheetDigest, target: 'dreamclose' },
              { closeId: handoff.closeId, remoteReceiptDigest: handoff.remoteReceiptDigest ?? null },
            );
            s.closeHandoff = {
              closeId: handoff.closeId!,
              introId: handoff.introId!,
              remoteReceiptDigest: handoff.remoteReceiptDigest ?? null,
              receiptDigest: he.envelopeDigest,
              handedOffAt: he.timestamp,
            };
            return {
              state: s,
              parentDigest: pDigest,
              envlp: he,
              buildResponse: async () =>
                json({ ok: true, closeHandoff: s.closeHandoff, receiptDigest: he.envelopeDigest, handoffOutcome: handoff }),
            };
          });
        }

        if (method === 'GET' && seg[2] === 'verify') {
          const chain = await loadChain(env, state);
          const chainChecks = await verifyChain(chain);
          const semChecks = semanticChecks(state, chain);
          const checks = [...chainChecks, ...semChecks];
          const verified = checks.every((c) => c.ok);
          return json({ ok: true, verified, chainLength: chain.length, checks });
        }

        if (method === 'GET' && seg[2] === 'envelopes' && seg[3]) {
          const digest = seg[3];
          // Hard privacy rule: position envelopes are NEVER served.
          if (state.positionDigests.a === digest || state.positionDigests.b === digest) {
            return err('private position envelope — never served', 403, {
              detail: 'Position contents (including walk-away) are never returned by any read endpoint.',
            });
          }
          const e = await getEnvelope(env, digest);
          if (!e) return err('envelope not found', 404);
          if (!state.envelopes.includes(digest)) return err('envelope is not part of this negotiation', 404);
          return json({ ok: true, envelope: e });
        }
      }

      return err('not found', 404);
    } catch (e) {
      return json({ ok: false, error: e instanceof Error ? e.message : 'internal error' }, 500);
    }
  },
};
