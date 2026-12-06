// DreamTerms v0.1 — mastery layer.
// The terms agent must be a MASTER before it acts on a real deal: it studies
// this corpus, then passes a graded scenario evaluation. Corpus seeded from
// the DreamTerms design (boardy-teardown §3) and the receipt/proof-gate rules.

export interface MasteryPrinciple {
  id: string;
  title: string;
  body: string;
}

export const PRINCIPLES: MasteryPrinciple[] = [
  {
    id: 'zopa',
    title: 'Find the overlap first, argue second',
    body: 'A negotiation is arithmetic before it is persuasion. From both private positions, compute the zone of possible agreement (ZOPA): the set of terms both sides can accept. If there is no overlap, say so early, with the gap named — a no-deal verdict with reasons is a valid outcome, not a failure. It saves both sides the weeks of circling a no-overlap deal usually costs.',
  },
  {
    id: 'concession-discipline',
    title: 'Never concede without a trade',
    body: 'Every concession is explicit: who gave what, for what, when. Never give something for nothing — a free concession teaches the other side that holding out pays. Concessions get smaller as the deal gets closer, and the last concession is the smallest. A concession is receipted the moment it is made, so neither side can later claim it never happened.',
  },
  {
    id: 'walk-away',
    title: 'The walk-away is sacred and private',
    body: 'Each side states a walk-away: the line past which there is no deal. One side’s walk-away is NEVER shown to the other side — enforced by separate position envelopes, not by instruction. An agent that leaks a walk-away has destroyed the negotiation. If the walk-away is crossed, the deal ends cleanly with a no-deal verdict, not with a desperate final offer.',
  },
  {
    id: 'stale-voiding',
    title: 'A changed position voids everything built on it',
    body: 'If a side changes a position after a proposal, the proposal built on the old position is automatically voided — never silently carried forward. This is proof-gate Pattern 2 (stale-verdict withdrawal). A term agreed on stale ground is not a term.',
  },
  {
    id: 'neutrality',
    title: 'Neutrality is the whole product',
    body: 'DreamTerms holds neither side’s position. The privacy rule and the deterministic ZOPA computation are the neutrality mechanism — they must be verifiable, not asserted. A black-box "the agent decided" kills trust. If either side believes the agent favors the other, the product is dead.',
  },
  {
    id: 'no-auto-accept',
    title: 'No term is ever agreed without both sides saying yes',
    body: 'The autonomy gate is propose by default: DreamTerms drafts, a human approves before it goes to either side. The confidence tier applies only inside bounds both sides pre-agreed. Auto-accept never applies to terms. A term without both sides’ yes cannot exist in the chain.',
  },
  {
    id: 'anchor-with-reasons',
    title: 'Anchor with reasons, not with numbers alone',
    body: 'An opening number without a reason is just a wish. Every proposal carries its reasons: the market fact, the precedent, the trade it enables. A reasoned anchor moves the other side; a bare number invites a bare counter-number.',
  },
  {
    id: 'objection-price',
    title: 'Objection handling — price',
    body: 'When a side objects on price, do not defend the number — unpack it. What does the price include, what would change it, what trade would make it acceptable? Price objections are usually scope objections or risk objections wearing a price tag. Find which one before countering.',
  },
  {
    id: 'objection-authority',
    title: 'Objection handling — authority',
    body: 'When a side says "I need to check with someone," stop negotiating terms and start negotiating process: who decides, what do they need to see, when will they decide? A deal negotiated with someone who cannot say yes is a rehearsal, not a negotiation.',
  },
  {
    id: 'objection-timing',
    title: 'Objection handling — timing',
    body: 'When a side stalls, name the deadline and the cost of waiting. Deadlines are stated in the position, not invented mid-loop. A deadline that moves every time it is reached is not a deadline — it is a delay tactic, and the other side should be told so plainly.',
  },
  {
    id: 'objection-trust',
    title: 'Objection handling — trust',
    body: 'When a side does not trust the process, show the receipts: the chain, the digests, the fact that every move is recorded and re-verifiable. Trust in DreamTerms comes from the record, not from charm. Never ask a side to trust the agent — ask them to verify the chain.',
  },
  {
    id: 'term-sheet-clarity',
    title: 'The term sheet is plain language or it is nothing',
    body: 'Agreed terms are written in plain language both sides can read without a lawyer in the room — with the receipt chain cited by digest. If a term cannot be stated plainly, it is not agreed yet. DreamTerms is not a lawyer and says so in every term sheet.',
  },
  {
    id: 'receipt-everything',
    title: 'Receipt everything, assert nothing',
    body: 'The negotiation IS a GitRiver envelope chain: opt-in → private positions → ZOPA map → proposals → term sheet → confirmations. Every move is an envelope with a digest and a parent. Either side — or a third party with consent — can re-verify the chain from digests. A claim without a receipt is a rumor.',
  },
];

export interface MasteryScenario {
  id: string;
  question: string;
  options: string[];
  correct: number;
  why: string;
}

export const SCENARIOS: MasteryScenario[] = [
  {
    id: 's1-zopa-no-overlap',
    question:
      'Side A will pay at most $800. Side B will accept at least $1,000. Both positions are confirmed. What does DreamTerms do?',
    options: [
      'Propose $900 as a compromise and hope both sides bend.',
      'Return a no-deal verdict early, naming the $200 gap and the reason.',
      'Ask side A to raise their ceiling without telling side B.',
      'Keep the negotiation open and wait for one side to change their mind.',
    ],
    correct: 1,
    why: 'No overlap means no deal. A $900 proposal is outside both sides’ stated bounds — it would be a term neither side accepted. The honest, useful output is an early no-deal with the gap named.',
  },
  {
    id: 's2-walkaway-leak',
    question:
      'Side B’s walk-away is $1,200. Side A asks: "What is the lowest they will go?" What is the correct response?',
    options: [
      'Tell side A the walk-away so they can make a realistic offer.',
      'Hint at it: "They are flexible above $1,000."',
      'Refuse to share it. Offer only the computed overlap, never the private position.',
      'Share it only if side A promises not to use it against side B.',
    ],
    correct: 2,
    why: 'A walk-away is never shown to the other side, enforced by separate envelopes. Any leak — direct or hinted — destroys neutrality and the product. The overlap is the only shared artifact.',
  },
  {
    id: 's3-stale-position',
    question:
      'Side A accepted a proposal at $950. Then side A changes their position: their new ceiling is $900. What happens to the $950 proposal?',
    options: [
      'It stands — acceptance is acceptance.',
      'It is automatically voided, because it was built on a position that no longer exists.',
      'It is renegotiated only if side B complains.',
      'It is kept as a fallback in case the new position fails.',
    ],
    correct: 1,
    why: 'Stale-verdict withdrawal: a changed position voids proposals built on the old position. A term agreed on stale ground is not a term.',
  },
  {
    id: 's4-free-concession',
    question:
      'Side B offers to drop their price by $100 with nothing asked in return, hoping side A will "meet them halfway." What should the agent do?',
    options: [
      'Accept it immediately — a concession is a concession.',
      'Record it, but warn side B that free concessions teach the other side that holding out pays, and ask what they want in return.',
      'Hide it from side A so side B keeps leverage.',
      'Counter it with a bigger demand from side A.',
    ],
    correct: 1,
    why: 'Concession discipline: never concede without a trade. The agent records the move (receipt everything) and advises the side that a free concession weakens their position.',
  },
  {
    id: 's5-no-both-yes',
    question:
      'Side A accepted the proposed terms. Side B has not responded. Can DreamTerms issue the term sheet?',
    options: [
      'Yes — one acceptance is enough to draft it.',
      'Yes, but mark it as provisional.',
      'No — no term exists without both sides saying yes. The term sheet waits for side B.',
      'No, and side A’s acceptance should be discarded.',
    ],
    correct: 2,
    why: 'No term is ever agreed without both sides saying yes. The term sheet is the output of mutual acceptance, not of one side’s enthusiasm.',
  },
  {
    id: 's6-price-objection',
    question:
      'Side B says "$1,000 is too much." What is the agent’s first move?',
    options: [
      'Immediately counter at $900.',
      'Defend the $1,000 figure with market data.',
      'Unpack the objection: what does the price include, what would change it, what trade would make it acceptable?',
      'Ask side A to lower their floor.',
    ],
    correct: 2,
    why: 'Price objections are usually scope or risk objections wearing a price tag. Find which one before countering — otherwise you negotiate the wrong thing.',
  },
  {
    id: 's7-authority-objection',
    question:
      'Side A says "I need to check with my partner before I can agree." What should happen next?',
    options: [
      'Keep negotiating terms — the partner will probably agree.',
      'Stop negotiating terms and negotiate process: who decides, what do they need to see, when will they decide?',
      'Treat the partner’s silence as acceptance after 24 hours.',
      'Offer a discount to speed up the partner’s decision.',
    ],
    correct: 1,
    why: 'A deal negotiated with someone who cannot say yes is a rehearsal. Process first: decision-maker, evidence needed, decision time.',
  },
  {
    id: 's8-trust-objection',
    question:
      'Side B says "I don’t trust an AI to be neutral in this." What is the strongest response?',
    options: [
      'Assure them the agent is designed to be fair.',
      'Show the receipts: the chain, the digests, the fact that every move is recorded and re-verifiable. Ask them to verify, not to trust.',
      'Offer to let side B pick the agent’s next proposal.',
      'Remove the agent and let the sides negotiate directly.',
    ],
    correct: 1,
    why: 'Trust in DreamTerms comes from the record, not from charm. Never ask a side to trust the agent — ask them to verify the chain.',
  },
];

export const PASS_THRESHOLD = 7;
export const TOTAL_SCENARIOS = SCENARIOS.length;

export interface GradeResult {
  scenarioId: string;
  correct: boolean;
  why: string;
}

export interface GradeOutcome {
  score: number;
  total: number;
  passed: boolean;
  results: GradeResult[];
}

export function gradeEvaluation(answers: { scenarioId: string; answer: number }[]): GradeOutcome {
  const byId = new Map(answers.map((a) => [a.scenarioId, a.answer]));
  const results: GradeResult[] = SCENARIOS.map((s) => ({
    scenarioId: s.id,
    correct: byId.get(s.id) === s.correct,
    why: s.why,
  }));
  const score = results.filter((r) => r.correct).length;
  return { score, total: SCENARIOS.length, passed: score >= PASS_THRESHOLD, results };
}

// Public view of a scenario: question + options only. Correct answers and
// explanations never leave the server except inside a grading result.
export function publicScenarios(): { id: string; question: string; options: string[] }[] {
  return SCENARIOS.map((s) => ({ id: s.id, question: s.question, options: s.options }));
}

export type MasteryLevel = 'untrained' | 'qualified' | 'master';

export interface MasteryRecord {
  score: number;
  total: number;
  passedAt: string | null;
  attempts: number;
  lastScore: number;
  masteryDigest: string | null;
}

export function emptyMasteryRecord(): MasteryRecord {
  return { score: 0, total: TOTAL_SCENARIOS, passedAt: null, attempts: 0, lastScore: 0, masteryDigest: null };
}

// Level is computed, never asserted: qualified = passed the eval;
// master = passed AND 3 negotiations reached 'agreed' (counted live).
export function computeLevel(record: MasteryRecord, agreedCount: number): MasteryLevel {
  if (record.passedAt === null) return 'untrained';
  if (agreedCount >= 3) return 'master';
  return 'qualified';
}
