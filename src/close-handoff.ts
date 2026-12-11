// DreamTerms -> DreamClose optional Service Binding handoff.
// Dispatches a dreamconnect.handoff.v1 payload (target: "dreamclose") once an
// agreement is finalized (both sides confirmed, termSheetDigest present, and
// mastery passed). Strictly fail-closed when INBOUND_API_KEY is missing or
// DreamClose rejects/errors, and NEVER leaks private contacts or walk-aways.

import type { NegotiationState, ProposalRecord } from './core';

export const HANDOFF_VERSION = 'dreamconnect.handoff.v1';
const HEX64 = /^[a-f0-9]{64}$/;

export interface DreamCloseHandoffPayload {
  product: 'dreamterms';
  handoffVersion: typeof HANDOFF_VERSION;
  target: 'dreamclose';
  introId: string;
  introHeadDigest: string;
  agent: {
    id: string;
    name: string;
    offers: string[];
    priceMin: number | null;
    priceModel: string | null;
  };
  user: {
    id: string;
    name: string;
    needKeywords: string[];
    budgetMin: number | null;
    budgetMax: number | null;
  };
  scores: {
    preFilter: number;
    judgeAgent: number;
    judgeUser: number;
  };
}

export interface DreamCloseHandoffOutcome {
  attempted: boolean;
  handedOff: boolean;
  status: 'not_configured' | 'failed_closed' | 'remote_rejected' | 'remote_error' | 'handed_off';
  httpStatus?: number;
  error?: string;
  detail?: string;
  introId?: string;
  closeId?: string;
  remoteReceiptDigest?: string | null;
  duplicate?: boolean;
}

function findAgreedProposal(state: NegotiationState): ProposalRecord | null {
  if (state.termSheetProposal) {
    const exact = state.proposals.find((p) => p.digest === state.termSheetProposal && p.status === 'accepted');
    if (exact) return exact;
  }
  const accepted = state.proposals.filter((p) => p.status === 'accepted');
  return accepted.length > 0 ? accepted[accepted.length - 1] : null;
}

export function buildDreamCloseHandoffPayload(state: NegotiationState): DreamCloseHandoffPayload | null {
  if (state.status !== 'agreed') return null;
  if (!state.confirmations.a || !state.confirmations.b) return null;
  if (!state.termSheetDigest || !HEX64.test(state.termSheetDigest)) return null;
  const proposal = findAgreedProposal(state);
  if (!proposal) return null;

  const agreedPrice = typeof proposal.terms.price === 'number' && Number.isFinite(proposal.terms.price)
    ? proposal.terms.price
    : null;

  // Public agreed facts ONLY: never include private party contacts or private positions.
  return {
    product: 'dreamterms',
    handoffVersion: HANDOFF_VERSION,
    target: 'dreamclose',
    introId: `dt-${state.id}`,
    introHeadDigest: state.termSheetDigest,
    agent: {
      id: `party-a-${state.id}`,
      name: state.parties.a.name,
      offers: [...proposal.terms.terms],
      priceMin: agreedPrice,
      priceModel: agreedPrice !== null ? 'fixed' : null,
    },
    user: {
      id: `party-b-${state.id}`,
      name: state.parties.b.name,
      needKeywords: [state.title],
      budgetMin: agreedPrice,
      budgetMax: agreedPrice,
    },
    scores: {
      preFilter: 1,
      judgeAgent: 100,
      judgeUser: 100,
    },
  };
}

export async function dispatchDreamCloseHandoff(opts: {
  service: Fetcher | undefined;
  inboundApiKey: string | undefined;
  masteryPassed: boolean;
  state: NegotiationState;
}): Promise<DreamCloseHandoffOutcome> {
  if (!opts.service || typeof opts.service.fetch !== 'function') {
    return {
      attempted: false,
      handedOff: false,
      status: 'not_configured',
      detail: 'DREAMCLOSE_SERVICE binding is not configured',
    };
  }
  if (!opts.masteryPassed) {
    return {
      attempted: false,
      handedOff: false,
      status: 'failed_closed',
      error: 'mastery-required',
      detail: 'Mastery evaluation must be passed before handing off to DreamClose',
    };
  }
  const apiKey = typeof opts.inboundApiKey === 'string' ? opts.inboundApiKey.trim() : '';
  if (!apiKey) {
    return {
      attempted: false,
      handedOff: false,
      status: 'failed_closed',
      error: 'inbound-api-key-missing',
      detail: 'INBOUND_API_KEY secret missing; refusing unauthenticated DREAMCLOSE_SERVICE handoff',
    };
  }
  const payload = buildDreamCloseHandoffPayload(opts.state);
  if (!payload) {
    return {
      attempted: false,
      handedOff: false,
      status: 'failed_closed',
      error: 'agreement-not-finalized',
      detail: 'Negotiation must be agreed with both confirmations and a valid termSheetDigest',
    };
  }

  let res: Response;
  try {
    res = await opts.service.fetch('https://dreamclose/handoff', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    return {
      attempted: true,
      handedOff: false,
      status: 'remote_error',
      error: 'dreamclose-service-unreachable',
      detail: e instanceof Error ? e.message : String(e),
      introId: payload.introId,
    };
  }

  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    closeId?: string;
    receiptDigest?: string;
    duplicate?: boolean;
    error?: string;
  };
  if (!res.ok || data.ok !== true || typeof data.closeId !== 'string' || !data.closeId.trim()) {
    return {
      attempted: true,
      handedOff: false,
      status: 'remote_rejected',
      httpStatus: res.status,
      error: typeof data.error === 'string' && data.error ? data.error : 'dreamclose-handoff-rejected',
      detail: `DreamClose /handoff rejected request with HTTP ${res.status}`,
      introId: payload.introId,
    };
  }

  return {
    attempted: true,
    handedOff: true,
    status: 'handed_off',
    httpStatus: res.status,
    introId: payload.introId,
    closeId: data.closeId,
    remoteReceiptDigest: typeof data.receiptDigest === 'string' ? data.receiptDigest : null,
    duplicate: Boolean(data.duplicate),
  };
}
