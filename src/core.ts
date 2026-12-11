// DreamTerms v0.1 — pure core.
// Canonical JSON + SHA-256 GitRiver envelopes, ZOPA computation, chain verification.
// No Worker APIs here except crypto.subtle (available in Workers and Node 18+).
// Receipt rules follow ~/workspace/dreamnet/university-repair-2026-12-05/receipt-unification-spec.md:
// one hash (SHA-256), canonical JSON, one schema. Ed25519 signing is a LATER step —
// v0.1 envelopes are explicitly unsigned (signature: null). Never fake a signature.

// ---------------------------------------------------------------------------
// Canonical JSON — dreamnet.canonical-json.v1 (Leg E, P7, Dec 6 2026).
// ONE canonicalization shared byte-for-byte by DreamTerms, DreamClose and
// DreamConnect: object keys sorted lexicographically (recursive), no
// whitespace, numbers per JSON.stringify (NOT full RFC 8785 JCS — number
// serialization follows JSON.stringify; the rule is pinned here and the
// verifier recomputes with the same rule). `undefined` follows
// JSON.stringify semantics: object keys with undefined values are dropped,
// undefined array items become null. This is the pre-existing DreamTerms
// rule; adopting it in DreamClose / DreamConnect changes NO digest for any
// JSON-representable value (stored payloads are JSON-parsed, so they never
// contain undefined) — every existing chain keeps verifying byte-identically.
// Pinned test vector (asserted in each service's tests):
//   canonicalize({b:1,a:{d:4,c:3}}) === '{"a":{"c":3,"d":4},"b":1}'
//   canonicalize({z:[1,undefined,{b:2,a:1}],a:undefined,n:1.5,s:'x'})
//     === '{"n":1.5,"s":"x","z":[1,null,{"a":1,"b":2}]}'
// ---------------------------------------------------------------------------
export const CANONICAL_JSON_VERSION = 'dreamnet.canonical-json.v1';

export function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalize: non-finite number');
    return JSON.stringify(value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v) => (v === undefined ? 'null' : canonicalize(v))).join(',') + ']';
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    // Like JSON.stringify: keys with undefined values are dropped.
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(obj[k])).join(',') + '}';
  }
  throw new Error('canonicalize: unsupported value type ' + typeof value);
}

export async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------
export const RECEIPT_VERSION = 'dreamterms.receipt.v1';

export type ReceiptType =
  | 'negotiation.created'
  | 'negotiation.position'
  | 'negotiation.zopa'
  | 'negotiation.proposal'
  | 'negotiation.acceptance'
  | 'negotiation.rejection'
  | 'negotiation.void'
  | 'negotiation.term_sheet'
  | 'negotiation.confirmation'
  | 'negotiation.mastery'
  | 'negotiation.voice_call'
  | 'negotiation.handoff_received'
  | 'negotiation.close_handoff'
  | 'fnv1a-rehash';

export interface Envelope {
  receiptVersion: string;
  receiptType: ReceiptType;
  inputHash: string;
  outputHash: string;
  priorReceiptHash: string | null;
  envelopeDigest: string;
  parentDigest: string | null;
  timestamp: string;
  host: string;
  actor: { id: string; role: string };
  signature: null;
  appendOnly: true;
  authorityGranted: false;
  executionAllowed: false;
  remoteDelivered: false;
  visibility: 'PRIVATE';
  artifactType: string;
  payload: { input: unknown; output: unknown; [k: string]: unknown };
}

export interface CreateEnvelopeOpts {
  receiptType: ReceiptType;
  input: unknown;
  output: unknown;
  parentDigest: string | null;
  priorReceiptHash: string | null;
  actor: { id: string; role: string };
  artifactType: string;
  payloadExtra?: Record<string, unknown>;
  host: string;
  timestamp?: string;
}

export async function createEnvelope(opts: CreateEnvelopeOpts): Promise<Envelope> {
  const inputHash = await sha256Hex(canonicalize(opts.input));
  const outputHash = await sha256Hex(canonicalize(opts.output));
  const body = {
    receiptVersion: RECEIPT_VERSION,
    receiptType: opts.receiptType,
    inputHash,
    outputHash,
    priorReceiptHash: opts.priorReceiptHash,
    parentDigest: opts.parentDigest,
    timestamp: opts.timestamp ?? new Date().toISOString(),
    host: opts.host,
    actor: opts.actor,
    signature: null,
    appendOnly: true as const,
    authorityGranted: false as const,
    executionAllowed: false as const,
    remoteDelivered: false as const,
    visibility: 'PRIVATE' as const,
    artifactType: opts.artifactType,
    payload: { input: opts.input, output: opts.output, ...(opts.payloadExtra ?? {}) },
  };
  const envelopeDigest = await sha256Hex(canonicalize(body));
  return { ...body, envelopeDigest };
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const HEX64 = /^[a-f0-9]{64}$/;

export async function verifyEnvelope(env: Envelope): Promise<Check[]> {
  const checks: Check[] = [];
  const digestOk = HEX64.test(env.envelopeDigest);
  checks.push({ name: 'digest-format', ok: digestOk, detail: digestOk ? 'envelopeDigest is 64 lowercase hex' : 'envelopeDigest fails ^[a-f0-9]{64}$' });
  const inputHash = await sha256Hex(canonicalize(env.payload.input));
  checks.push({ name: 'input-hash', ok: inputHash === env.inputHash, detail: inputHash === env.inputHash ? 'inputHash re-derives from payload.input' : 'inputHash MISMATCH' });
  const outputHash = await sha256Hex(canonicalize(env.payload.output));
  checks.push({ name: 'output-hash', ok: outputHash === env.outputHash, detail: outputHash === env.outputHash ? 'outputHash re-derives from payload.output' : 'outputHash MISMATCH' });
  const { envelopeDigest: _d, ...rest } = env as Envelope & { envelopeDigest: string };
  void _d;
  const recomputed = await sha256Hex(canonicalize(rest));
  checks.push({ name: 'envelope-digest', ok: recomputed === env.envelopeDigest, detail: recomputed === env.envelopeDigest ? 'envelopeDigest re-derives from body' : 'envelopeDigest MISMATCH' });
  const literalsOk =
    env.appendOnly === true &&
    env.authorityGranted === false &&
    env.executionAllowed === false &&
    env.remoteDelivered === false &&
    env.visibility === 'PRIVATE';
  checks.push({ name: 'chassis-literals', ok: literalsOk, detail: literalsOk ? 'appendOnly/authorityGranted/executionAllowed/remoteDelivered/visibility literals hold' : 'chassis literal VIOLATED' });
  checks.push({
    name: 'signing',
    ok: env.signature === null,
    detail: env.signature === null ? 'unsigned v0.1 — Ed25519 signing is a later step, not faked' : 'unexpected signature value',
  });
  return checks;
}

// Verify an ordered chain: every envelope verifies, and each envelope's
// parentDigest / priorReceiptHash resolve to the previous envelope's digest.
export async function verifyChain(envelopes: Envelope[]): Promise<Check[]> {
  const checks: Check[] = [];
  for (let i = 0; i < envelopes.length; i++) {
    const env = envelopes[i];
    const per = await verifyEnvelope(env);
    for (const c of per) checks.push({ ...c, name: `env[${i}].${c.name}` });
    if (i === 0) {
      checks.push({
        name: 'env[0].genesis',
        ok: env.parentDigest === null && env.priorReceiptHash === null,
        detail: env.parentDigest === null && env.priorReceiptHash === null ? 'genesis envelope has null parent/prior' : 'first envelope is not a genesis (parent/prior non-null)',
      });
    } else {
      const prev = envelopes[i - 1];
      checks.push({
        name: `env[${i}].parent-link`,
        ok: env.parentDigest === prev.envelopeDigest,
        detail: env.parentDigest === prev.envelopeDigest ? 'parentDigest resolves to previous envelope' : 'parentDigest does NOT resolve to previous envelope',
      });
      checks.push({
        name: `env[${i}].prior-link`,
        ok: env.priorReceiptHash === prev.envelopeDigest,
        detail: env.priorReceiptHash === prev.envelopeDigest ? 'priorReceiptHash resolves to previous envelope' : 'priorReceiptHash does NOT resolve to previous envelope',
      });
    }
  }
  return checks;
}

// ---------------------------------------------------------------------------
// FNV-1a re-hash envelope (Leg E, P7, Dec 6 2026) — receipt-unification
// spec §5. Migration is Brandon's decision; this leg implements the
// envelope ONLY. No legacy record is migrated, rewritten or relabelled by
// this code, and no existing chain is touched.
//
// A legacy receipt issued under FNV-1a is carried forward by a SHA-256
// re-hash envelope: the original FNV-1a digest is recorded VERBATIM inside
// the envelope, and the envelope's own SHA-256 digests are re-derived from
// the source record bytes. The envelope NEVER validates the FNV-1a digest
// (it never recomputes FNV-1a, never compares against a recomputed value)
// and NEVER relabels it (the original digest string stays exactly as
// issued, e.g. `fnv1a-...`). What the verifier checks is: the envelope
// itself verifies (input/output/envelope digests re-derive), the recorded
// original digest is the one the migration cited (verbatim string match
// against the source record's claimed digest), and the SHA-256 re-hashes
// re-derive from the source bytes/inputs/outputs. A migrated receipt
// therefore carries its pre-migration caveat (FNV-1a was forgeable when
// issued) — the re-hash proves *these bytes* were the ones receipted, not
// that the original receipt could not have been forged at issuance.
// ---------------------------------------------------------------------------

export interface LegacyRehashSource {
  /** The legacy digest, recorded verbatim (e.g. 'fnv1a-...'). Never recomputed, never relabelled. */
  originalReceiptDigest: string;
  /** Names the original scheme explicitly, e.g. 'FNV-1a'. */
  originalReceiptHashAlgorithm: string;
  /** Where the original receipt lives (CAS digest / path / lake record). */
  originalReceiptLocation: string;
  /** The original receipt's bytes, as issued, byte-for-byte. */
  originalReceiptBytes: string;
  /** The original receipt's inputs, as parsed values. */
  originalInput: unknown;
  /** The original receipt's outputs, as parsed values. */
  originalOutput: unknown;
  /** Human-readable migration note (date, migrator, reason). Informational; the digests are the evidence. */
  migrationNote: string;
}

export interface RehashEnvelopeDetail {
  originalReceiptDigest: string;
  originalReceiptHashAlgorithm: string;
  originalReceiptBytesDigest: string;
  originalReceiptLocation: string;
  rehashedInputHash: string;
  rehashedOutputHash: string;
  migrationNote: string;
}

export async function createRehashEnvelope(opts: {
  source: LegacyRehashSource;
  parentDigest: string | null;
  priorReceiptHash: string | null;
  actor: { id: string; role: string };
  artifactType: string;
  host: string;
  timestamp?: string;
}): Promise<{ envelope: Envelope; detail: RehashEnvelopeDetail }> {
  const detail: RehashEnvelopeDetail = {
    originalReceiptDigest: opts.source.originalReceiptDigest,
    originalReceiptHashAlgorithm: opts.source.originalReceiptHashAlgorithm,
    // SHA-256 of the original receipt's bytes, as issued — NOT of the FNV-1a digest.
    originalReceiptBytesDigest: await sha256Hex(opts.source.originalReceiptBytes),
    originalReceiptLocation: opts.source.originalReceiptLocation,
    rehashedInputHash: await sha256Hex(canonicalize(opts.source.originalInput)),
    rehashedOutputHash: await sha256Hex(canonicalize(opts.source.originalOutput)),
    migrationNote: opts.source.migrationNote,
  };
  const envelope = await createEnvelope({
    receiptType: 'fnv1a-rehash',
    input: {
      originalReceiptDigest: detail.originalReceiptDigest,
      originalReceiptHashAlgorithm: detail.originalReceiptHashAlgorithm,
      originalReceiptLocation: detail.originalReceiptLocation,
    },
    output: detail,
    parentDigest: opts.parentDigest,
    priorReceiptHash: opts.priorReceiptHash,
    actor: opts.actor,
    artifactType: opts.artifactType,
    host: opts.host,
    timestamp: opts.timestamp,
  });
  return { envelope, detail };
}

// Verify a re-hash envelope against its source record. The FNV-1a digest is
// checked for VERBATIM recording only (envelope value === the source
// record's claimed digest string); it is never recomputed as FNV-1a and
// never validated as a hash. The SHA-256 fields must all re-derive from the
// source bytes/inputs/outputs.
export async function verifyRehashEnvelope(env: Envelope, source: LegacyRehashSource): Promise<Check[]> {
  const checks: Check[] = [];
  const per = await verifyEnvelope(env);
  for (const c of per) checks.push({ ...c, name: `rehash.${c.name}` });
  checks.push({
    name: 'rehash.receipt-type',
    ok: env.receiptType === 'fnv1a-rehash',
    detail: env.receiptType === 'fnv1a-rehash' ? 'envelope is a fnv1a-rehash receipt' : `receiptType is ${env.receiptType}, not fnv1a-rehash`,
  });
  const detail = env.payload.output as unknown as RehashEnvelopeDetail;
  const recorded = (env.payload.input as Record<string, unknown>)?.originalReceiptDigest;
  checks.push({
    name: 'rehash.original-digest-verbatim',
    ok: recorded === source.originalReceiptDigest && detail.originalReceiptDigest === source.originalReceiptDigest,
    detail:
      recorded === source.originalReceiptDigest && detail.originalReceiptDigest === source.originalReceiptDigest
        ? 'original FNV-1a digest recorded verbatim (never recomputed, never relabelled)'
        : 'original digest NOT recorded verbatim',
  });
  checks.push({
    name: 'rehash.original-algorithm-named',
    ok: detail.originalReceiptHashAlgorithm === source.originalReceiptHashAlgorithm,
    detail: `original scheme named as ${detail.originalReceiptHashAlgorithm}`,
  });
  const bytesDigest = await sha256Hex(source.originalReceiptBytes);
  checks.push({
    name: 'rehash.bytes-digest',
    ok: bytesDigest === detail.originalReceiptBytesDigest,
    detail: bytesDigest === detail.originalReceiptBytesDigest ? 'originalReceiptBytesDigest re-derives from source bytes' : 'originalReceiptBytesDigest MISMATCH',
  });
  const inputHash = await sha256Hex(canonicalize(source.originalInput));
  checks.push({
    name: 'rehash.input-hash',
    ok: inputHash === detail.rehashedInputHash,
    detail: inputHash === detail.rehashedInputHash ? 'rehashedInputHash re-derives from source inputs' : 'rehashedInputHash MISMATCH',
  });
  const outputHash = await sha256Hex(canonicalize(source.originalOutput));
  checks.push({
    name: 'rehash.output-hash',
    ok: outputHash === detail.rehashedOutputHash,
    detail: outputHash === detail.rehashedOutputHash ? 'rehashedOutputHash re-derives from source outputs' : 'rehashedOutputHash MISMATCH',
  });
  return checks;
}

// ---------------------------------------------------------------------------
// Positions + ZOPA (deterministic overlap from two private positions)
// ---------------------------------------------------------------------------
export interface PositionInput {
  priceMin: number | null; // lowest price this side will accept (seller floor)
  priceMax: number | null; // highest price this side will accept (buyer ceiling)
  mustHaves: string[];
  terms: string[]; // terms this side accepts
  tradeables: { item: string; wants: string }[];
  deadline: string | null;
  good: string; // what "good" looks like
}

export interface ZopaResult {
  verdict: 'overlap' | 'no-deal';
  priceOverlap: { min: number; max: number } | null;
  priceGap: { floor: number; ceiling: number; gap: number; floorSetBy: string; ceilingSetBy: string } | null;
  commonTerms: string[];
  tradeableSwaps: { aGives: string; bGives: string }[];
  reasons: string[];
}

const norm = (s: string) => s.trim().toLowerCase();

export function computeZopa(a: PositionInput, b: PositionInput): ZopaResult {
  const floor = Math.max(a.priceMin ?? -Infinity, b.priceMin ?? -Infinity);
  const ceiling = Math.min(a.priceMax ?? Infinity, b.priceMax ?? Infinity);
  const reasons: string[] = [];
  let priceOverlap: { min: number; max: number } | null = null;
  let priceGap: ZopaResult['priceGap'] = null;

  const floorSetBy =
    a.priceMin === floor && b.priceMin === floor ? 'both' : a.priceMin === floor ? 'a' : 'b';
  const ceilingSetBy =
    a.priceMax === ceiling && b.priceMax === ceiling ? 'both' : a.priceMax === ceiling ? 'a' : 'b';

  if (floor === -Infinity && ceiling === Infinity) {
    reasons.push('no price bounds stated by either side');
  } else if (floor <= ceiling) {
    priceOverlap = { min: floor, max: ceiling };
  } else {
    priceGap = { floor, ceiling, gap: floor - ceiling, floorSetBy, ceilingSetBy };
    reasons.push(
      `no price overlap: lowest acceptable price $${floor} exceeds highest acceptable price $${ceiling} by $${floor - ceiling}`,
    );
  }

  const seen = new Set<string>();
  const commonTerms: string[] = [];
  for (const t of a.terms) {
    if (b.terms.some((u) => norm(u) === norm(t)) && !seen.has(norm(t))) {
      seen.add(norm(t));
      commonTerms.push(t);
    }
  }

  const tradeableSwaps: { aGives: string; bGives: string }[] = [];
  for (const ta of a.tradeables) {
    for (const tb of b.tradeables) {
      if (norm(ta.wants) === norm(tb.item) && norm(tb.wants) === norm(ta.item)) {
        tradeableSwaps.push({ aGives: ta.item, bGives: tb.item });
      }
    }
  }

  const verdict = priceGap !== null
    ? 'no-deal'
    : priceOverlap !== null || commonTerms.length > 0 || tradeableSwaps.length > 0
      ? 'overlap'
      : 'no-deal';
  if (verdict === 'no-deal') {
    if (priceGap !== null) {
      if (commonTerms.length > 0 || tradeableSwaps.length > 0) {
        reasons.push('common terms exist but do not bridge the price gap');
      } else {
        reasons.push('no common terms or tradeable swaps bridge the price gap');
      }
    } else {
      reasons.push('no price bounds stated and no common terms or tradeable swaps');
    }
  }
  return { verdict, priceOverlap, priceGap, commonTerms, tradeableSwaps, reasons };
}

// ---------------------------------------------------------------------------
// Negotiation state + pure transitions
// ---------------------------------------------------------------------------
export interface ProposalTerms {
  price: number | null;
  terms: string[];
  note: string;
}

export interface ProposalRecord {
  digest: string;
  side: 'a' | 'b';
  action: 'propose' | 'counter';
  terms: ProposalTerms;
  inReplyTo: string | null;
  positionVersions: { a: number; b: number };
  status: 'open' | 'accepted' | 'rejected' | 'void';
  acceptances: ('a' | 'b')[];
}

export interface CloseHandoffReceipt {
  closeId: string;
  introId: string;
  remoteReceiptDigest: string | null;
  receiptDigest: string;
  handedOffAt: string;
}

export interface NegotiationState {
  id: string;
  title: string;
  // contact is an opted-in phone (E.164) for voice calls about THIS negotiation
  // only. It is never served by any read endpoint — the voice endpoint checks
  // the requested number against it server-side.
  parties: { a: { name: string; contact?: string }; b: { name: string; contact?: string } };
  status: 'open' | 'agreed';
  createdAt: string;
  headDigest: string | null;
  envelopes: string[];
  positionVersions: { a: number; b: number };
  positionDigests: { a: string | null; b: string | null };
  proposals: ProposalRecord[];
  zopaDigest: string | null;
  termSheetDigest: string | null;
  termSheetProposal: string | null;
  confirmations: { a: boolean; b: boolean };
  closeHandoff?: CloseHandoffReceipt | null;
}

// Proposals whose recorded position versions are older than the current
// versions are stale and must be voided. Pure: returns the stale ones.
export function staleProposals(state: NegotiationState): ProposalRecord[] {
  return state.proposals.filter(
    (p) =>
      p.status === 'open' &&
      (p.positionVersions.a !== state.positionVersions.a || p.positionVersions.b !== state.positionVersions.b),
  );
}

// Public view: NEVER includes position contents. Position envelopes are
// referenced by digest only; their payloads are never served by any endpoint.
export function publicNegotiationView(state: NegotiationState): Record<string, unknown> {
  return {
    id: state.id,
    title: state.title,
    parties: {
      a: { name: state.parties.a.name, hasContact: !!state.parties.a.contact },
      b: { name: state.parties.b.name, hasContact: !!state.parties.b.contact },
    },
    status: state.status,
    createdAt: state.createdAt,
    headDigest: state.headDigest,
    positionsSubmitted: { a: state.positionDigests.a !== null, b: state.positionDigests.b !== null },
    positionVersions: state.positionVersions,
    proposals: state.proposals.map((p) => ({
      digest: p.digest,
      side: p.side,
      action: p.action,
      terms: p.terms,
      inReplyTo: p.inReplyTo,
      status: p.status,
      acceptances: p.acceptances,
    })),
    zopaDigest: state.zopaDigest,
    termSheetDigest: state.termSheetDigest,
    confirmations: state.confirmations,
    ...(state.closeHandoff ? { closeHandoff: state.closeHandoff } : {}),
    envelopeCount: state.envelopes.length,
  };
}

// Semantic checks on top of the cryptographic chain verification.
export function semanticChecks(state: NegotiationState, envelopes: Envelope[]): Check[] {
  const checks: Check[] = [];
  const byDigest = new Map(envelopes.map((e) => [e.envelopeDigest, e]));

  const accepted = state.proposals.filter((p) => p.status === 'accepted');
  const voidAccepted = accepted.filter((p) => {
    const voidEnv = envelopes.find(
      (e) => e.receiptType === 'negotiation.void' && (e.payload.output as Record<string, unknown>)?.voidedProposal === p.digest,
    );
    return voidEnv !== undefined;
  });
  checks.push({
    name: 'no-void-accepted',
    ok: voidAccepted.length === 0,
    detail: voidAccepted.length === 0 ? 'no accepted proposal was voided' : `${voidAccepted.length} accepted proposal(s) were voided`,
  });

  if (state.termSheetDigest) {
    const tsEnv = byDigest.get(state.termSheetDigest);
    const cited = tsEnv ? ((tsEnv.payload.output as Record<string, unknown>)?.proposalDigest as string | undefined) : undefined;
    const citedProposal = state.proposals.find((p) => p.digest === cited);
    checks.push({
      name: 'term-sheet-cites-accepted-proposal',
      ok: !!citedProposal && citedProposal.status === 'accepted',
      detail: citedProposal && citedProposal.status === 'accepted' ? 'term sheet cites an accepted proposal' : 'term sheet does NOT cite an accepted proposal',
    });
    if (citedProposal) {
      const bothAccepted =
        citedProposal.acceptances.includes('a') && citedProposal.acceptances.includes('b');
      checks.push({
        name: 'term-sheet-both-sides-yes',
        ok: bothAccepted,
        detail: bothAccepted ? 'both sides accepted the cited proposal' : 'a term exists without both sides saying yes',
      });
    }
  } else {
    checks.push({ name: 'term-sheet-cites-accepted-proposal', ok: true, detail: 'no term sheet yet — check not applicable' });
  }

  // Every envelope digest in state must resolve to a loaded envelope.
  const missing = state.envelopes.filter((d) => !byDigest.has(d));
  checks.push({
    name: 'state-envelopes-resolve',
    ok: missing.length === 0,
    detail: missing.length === 0 ? 'every envelope digest in state resolves' : `${missing.length} envelope digest(s) in state do not resolve`,
  });

  return checks;
}
