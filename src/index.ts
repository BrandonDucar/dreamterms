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
  isE164,
  placeVoiceCall,
  getVoiceCallStatus,
  inboundTwiml,
  inboundGatherTwiml,
} from './twilio';
import { UI_HTML } from './ui';

export interface Env {
  KV: KVNamespace;
  TWILIO_CALLER_KEY?: string;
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

async function getState(env: Env, id: string): Promise<NegotiationState | null> {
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
  const raw = await env.KV.get(MASTERY_KEY);
  return raw ? (JSON.parse(raw) as MasteryRecord) : emptyMasteryRecord();
}

async function putMastery(env: Env, record: MasteryRecord): Promise<void> {
  await env.KV.put(MASTERY_KEY, JSON.stringify(record));
}

async function getIndex(env: Env): Promise<string[]> {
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
  for (const d of state.envelopes) {
    const e = await getEnvelope(env, d);
    if (e) out.push(e);
  }
  return out;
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
      // --- UI + health -----------------------------------------------------
      if (method === 'GET' && path === '/') {
        return new Response(UI_HTML, { headers: { 'content-type': 'text/html' } });
      }
      if (method === 'GET' && path === '/health') {
        return json({ ok: true, service: 'dreamterms', version: '0.1', receiptVersion: RECEIPT_VERSION });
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
        const record = await getMastery(env);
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
        await putMastery(env, record);
        const level = computeLevel(record, await agreedCount(env));
        return json({ ...outcome, level, masteryDigest });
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
        const e = await appendEnvelope(env, state, host, 'negotiation.voice_call', { to, message, negotiationId }, { sid: result.sid, status: result.status });
        await putState(env, state);
        return json({ ok: true, sid: result.sid, status: result.status, to: result.to, digest: e.envelopeDigest });
      }
      if (method === 'GET' && seg[0] === 'voice' && seg[1] === 'status' && seg[2]) {
        const { httpStatus, result } = await getVoiceCallStatus(env.TWILIO_CALLER_KEY, seg[2]);
        return json(result, httpStatus);
      }
      if (method === 'POST' && path === '/voice/inbound') {
        const form = await request.formData().catch(() => null);
        const from = form ? (form.get('From') as string | null) : null;
        return new Response(inboundTwiml(from), { headers: { 'content-type': 'text/xml' } });
      }
      if (method === 'POST' && path === '/voice/inbound-gather') {
        const form = await request.formData().catch(() => null);
        const digits = form ? (form.get('Digits') as string | null) : null;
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
        const e = await appendEnvelope(
          env,
          state,
          host,
          'negotiation.created',
          { title: state.title, parties: state.parties },
          { id },
        );
        await putState(env, state);
        const ids = await getIndex(env);
        ids.push(id);
        await env.KV.put(INDEX_KEY, JSON.stringify(ids));
        return json({ ok: true, id, optInReceipt: e.envelopeDigest, negotiation: publicNegotiationView(state) }, 201);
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
          const version = state.positionVersions[side] + 1;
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
            void ve;
          }
          await putState(env, state);
          return json({ ok: true, positionDigest: e.envelopeDigest, version, voided });
        }

        if (method === 'GET' && seg[2] === 'zopa') {
          if (!state.positionDigests.a || !state.positionDigests.b) {
            return err('both positions required before ZOPA', 409, { positionsSubmitted: { a: !!state.positionDigests.a, b: !!state.positionDigests.b } });
          }
          const envA = await getEnvelope(env, state.positionDigests.a);
          const envB = await getEnvelope(env, state.positionDigests.b);
          if (!envA || !envB) return err('position envelope missing from store', 500);
          const posA = (envA.payload.input as { position: PositionInput }).position;
          const posB = (envB.payload.input as { position: PositionInput }).position;
          const zopa = computeZopa(posA, posB);
          const zopaHash = await sha256Hex(canonicalize(zopa));
          if (state.zopaDigest) {
            const last = await getEnvelope(env, state.zopaDigest);
            if (last && last.outputHash === zopaHash) {
              return json({ ok: true, zopa, digest: state.zopaDigest, cached: true });
            }
          }
          const e = await appendEnvelope(
            env,
            state,
            host,
            'negotiation.zopa',
            { positionA: state.positionDigests.a, positionB: state.positionDigests.b },
            zopa,
          );
          state.zopaDigest = e.envelopeDigest;
          await putState(env, state);
          return json({ ok: true, zopa, digest: e.envelopeDigest, cached: false });
        }

        if (method === 'POST' && seg[2] === 'proposals') {
          const body = await readBody(request);
          if (!body) return err('need JSON body');
          const side = body.side as unknown;
          const action = body.action as unknown;
          if (side !== 'a' && side !== 'b') return err('need { side: "a" | "b", action }');
          if (action === 'propose' || action === 'counter') {
            if (!state.positionDigests.a || !state.positionDigests.b) return err('both positions required before proposals', 409);
            const terms = body.terms as Record<string, unknown> | undefined;
            if (!terms || !(terms.price === null || typeof terms.price === 'number') || !Array.isArray(terms.terms) || !terms.terms.every((t: unknown) => typeof t === 'string')) {
              return err('need { terms: { price: number | null, terms: string[], note?: string } }');
            }
            if (action === 'counter' && !isNonEmptyString(body.inReplyTo)) return err('counter requires inReplyTo (proposal digest)');
            if (action === 'counter' && !state.proposals.some((p) => p.digest === body.inReplyTo)) return err('inReplyTo proposal not found', 404);
            const proposalTerms = { price: (terms.price as number | null) ?? null, terms: terms.terms as string[], note: (terms.note as string) ?? '' };
            const e = await appendEnvelope(
              env,
              state,
              host,
              'negotiation.proposal',
              { side, action, terms: proposalTerms, inReplyTo: (body.inReplyTo as string) ?? null, positionVersions: state.positionVersions },
              { side, action, status: 'open' },
            );
            const rec: ProposalRecord = {
              digest: e.envelopeDigest,
              side: side as 'a' | 'b',
              action: action as 'propose' | 'counter',
              terms: proposalTerms,
              inReplyTo: (body.inReplyTo as string) ?? null,
              positionVersions: { ...state.positionVersions },
              status: 'open',
              acceptances: [],
            };
            state.proposals.push(rec);
            await putState(env, state);
            return json({ ok: true, proposalDigest: e.envelopeDigest, proposal: rec }, 201);
          }
          if (action === 'accept' || action === 'reject') {
            const proposalId = body.proposalId as unknown;
            if (!isNonEmptyString(proposalId)) return err('need { proposalId }');
            const rec = state.proposals.find((p) => p.digest === proposalId);
            if (!rec) return err('proposal not found', 404);
            if (rec.status !== 'open') return err(`proposal is ${rec.status}, not open`, 409);
            if (action === 'accept') {
              if (rec.acceptances.includes(side as 'a' | 'b')) return err('this side already accepted', 409);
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
              await putState(env, state);
              return json({ ok: true, proposal: rec, acceptanceDigest: e.envelopeDigest });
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
            await putState(env, state);
            return json({ ok: true, proposal: rec, rejectionDigest: e.envelopeDigest });
          }
          return err('action must be propose | counter | accept | reject');
        }

        if (method === 'GET' && seg[2] === 'term-sheet') {
          const accepted = state.proposals.filter((p) => p.status === 'accepted');
          if (accepted.length === 0) return err('no accepted proposal yet — nothing to put on a term sheet', 409);
          const proposal = accepted[accepted.length - 1];
          if (state.termSheetDigest && state.termSheetProposal === proposal.digest) {
            const tsEnv = await getEnvelope(env, state.termSheetDigest);
            const text = tsEnv ? ((tsEnv.payload.output as Record<string, unknown>).termSheet as string) : '';
            return json({ ok: true, termSheet: text, digest: state.termSheetDigest, confirmations: state.confirmations, cached: true });
          }
          const text = renderTermSheet(state, proposal);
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
          await putState(env, state);
          return json({ ok: true, termSheet: text, digest: e.envelopeDigest, confirmations: state.confirmations, cached: false });
        }

        if (method === 'POST' && seg[2] === 'confirm') {
          const body = await readBody(request);
          if (!body) return err('need JSON body');
          const side = body.side as unknown;
          if (side !== 'a' && side !== 'b') return err('need { side: "a" | "b" }');
          if (!state.termSheetDigest) return err('no term sheet yet — nothing to confirm', 409);
          if (state.confirmations[side as 'a' | 'b']) return err('this side already confirmed', 409);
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
          await putState(env, state);
          return json({ ok: true, confirmations: state.confirmations, status: state.status, confirmationDigest: e.envelopeDigest });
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
