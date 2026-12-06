// DreamTerms v0.1 — Twilio voice wiring.
// Calls go through the verity-twilio-caller worker (Brandon's number
// +1 (561) 765-6601). This service never holds Twilio credentials: the
// caller worker holds them, and this service authenticates to it with the
// TWILIO_CALLER_KEY worker secret (set via `wrangler secret put`, never in
// code, never printed).
//
// Endpoint contract of the caller worker (see ~/workspace/dreamnet/twilio-caller/):
//   GET  /health        -> { ok, configured } (no auth)
//   POST /call { to, message } -> { ok, sid, status, to } (Bearer CALLER_KEY)
//   GET  /call/<sid>    -> { ok, sid, status, to, duration, price }
//   POST /sms  { to, body }    -> BLOCKED by Twilio error 30034 (A2P 10DLC
//                                 registration needed — Brandon's console job)
//   POST /gather        -> Twilio webhook (Gather digit result)
//
// Rules (standing): no real call to anyone but Brandon without his explicit
// go on the exact message + recipient. Product flows call only users who
// opted into the product — here, opt-in means the party gave a contact phone
// in the negotiation, and the call is about that negotiation only.

export const TWILIO_WORKER_URL = 'https://twilio.dreamnet.ink';
export const BRANDON_NUMBER = '+15613378933';

export function isE164(s: unknown): s is string {
  return typeof s === 'string' && /^\+\d{10,15}$/.test(s);
}

export interface TwilioCallResult {
  ok: boolean;
  sid?: string;
  status?: string;
  to?: string;
  error?: string;
  code?: number | string;
}

export async function placeVoiceCall(
  callerKey: string | undefined,
  to: string,
  message: string,
): Promise<{ httpStatus: number; result: TwilioCallResult }> {
  if (!callerKey) {
    return { httpStatus: 503, result: { ok: false, error: 'voice not configured (TWILIO_CALLER_KEY secret missing)' } };
  }
  const res = await fetch(`${TWILIO_WORKER_URL}/call`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${callerKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ to, message }),
  });
  const result = (await res.json().catch(() => ({ ok: false, error: 'unparseable response from caller worker' }))) as TwilioCallResult;
  return { httpStatus: res.status, result };
}

export async function getVoiceCallStatus(
  callerKey: string | undefined,
  sid: string,
): Promise<{ httpStatus: number; result: TwilioCallResult }> {
  if (!callerKey) {
    return { httpStatus: 503, result: { ok: false, error: 'voice not configured (TWILIO_CALLER_KEY secret missing)' } };
  }
  const res = await fetch(`${TWILIO_WORKER_URL}/call/${encodeURIComponent(sid)}`, {
    headers: { Authorization: `Bearer ${callerKey}` },
  });
  const result = (await res.json().catch(() => ({ ok: false, error: 'unparseable response from caller worker' }))) as TwilioCallResult;
  return { httpStatus: res.status, result };
}

// Inbound-call webhook: Twilio posts form data (From, To, CallSid) when
// someone calls +1 (561) 765-6601. Pointing Twilio's voice webhook at this
// endpoint is a console step for Brandon. Returns TwiML.
export function inboundTwiml(from: string | null): string {
  const who = from ? ` from ${from}` : '';
  const msg = `Hello, this is DreamTerms calling${who} — the agent that finds the terms both sides can say yes to. Press 1 to hear about an open negotiation, or just stay on the line.`;
  return (
    `<Response><Say voice="alice">${escapeXml(msg)}</Say>` +
    `<Gather numDigits="1" action="/voice/inbound-gather" method="POST" timeout="10">` +
    `<Say voice="alice">Press 1 for your open negotiations, or stay on the line.</Say>` +
    `</Gather><Say voice="alice">Thanks, goodbye.</Say></Response>`
  );
}

export function inboundGatherTwiml(digits: string | null): string {
  const msg =
    digits === '1'
      ? 'Your open negotiations are listed at the DreamTerms service. We will text you the link. Goodbye.'
      : 'No problem, thanks for your time. Goodbye.';
  return `<Response><Say voice="alice">${escapeXml(msg)}</Say></Response>`;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
