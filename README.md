# DreamTerms v0.1

**Boardy finds the person; DreamTerms finds the deal.**

Two-sided negotiation as a live service. DreamTerms sits in the middle, learns each side's position separately and privately, computes the overlap, runs the counter-offer loop until both sides confirm the terms in writing, and hands off to DreamClose. Every move is a receipted GitRiver envelope — the negotiation is a hash-linked chain anyone can re-verify.

Live: `https://dreamterms.<workers>.workers.dev` (URL from `wrangler deploy`)

## Receipts (the whole point)

- One hash: SHA-256. One serialization: canonical JSON (object keys sorted recursively, no whitespace).
- Envelope: `receiptVersion` (`dreamterms.receipt.v1`), `receiptType` (registered, not free text), `inputHash` / `outputHash` (SHA-256 of the canonical JSON of the receipt's inputs/outputs, stored in `payload.input` / `payload.output` so the verifier re-derives them), `priorReceiptHash` + `parentDigest` (both resolve to the previous envelope), chassis literals (`appendOnly: true`, `authorityGranted: false`, `executionAllowed: false`, `remoteDelivered: false`, `visibility: "PRIVATE"`).
- **v0.1 is unsigned** (`signature: null`). Ed25519 signing is a later step, per the receipt-unification spec. A signature is never faked.
- Verify any negotiation at `GET /negotiations/:id/verify` — re-derives every digest, walks parent links, and checks no term exists without both sides' yes.

## Hard rules

- **Walk-away privacy:** one side's walk-away is never shown to the other side, enforced by separate position envelopes. Position envelopes are never served by any read endpoint (`GET /negotiations/:id/envelopes/:digest` returns 403 for them).
- **Stale-voiding:** a position change automatically voids open proposals built on the old position.
- **No auto-accept:** no term exists without both sides saying yes. The gate is `propose` by default.

## Mastery — the agent must be a master first

`GET /mastery` returns the training corpus (13 principles: ZOPA, concession discipline, walk-away privacy, stale-voiding, neutrality, no-auto-accept, anchoring, objection handling, term-sheet clarity, receipt-everything) and 8 graded scenarios (questions + options only — answers stay server-side). `POST /mastery/evaluate` grades server-side; pass is 7/8. Creating a negotiation requires a passed evaluation (409 `mastery-required` otherwise). Level is computed, never asserted: `qualified` on pass, `master` on pass + 3 agreed negotiations.

## API

| Method | Route | What it does |
|---|---|---|
| GET | `/` | Single-page UI |
| GET | `/health` | `{ ok, service, version }` |
| GET | `/mastery` | Corpus + scenarios + current level |
| POST | `/mastery/evaluate` | Grade the eval, record mastery |
| GET | `/negotiations` | List negotiations |
| POST | `/negotiations` | Create (mastery-gated) → id + opt-in receipt |
| GET | `/negotiations/:id` | Public view (no position contents, ever) |
| POST | `/negotiations/:id/positions` | Private position envelope per side; voids stale proposals |
| GET | `/negotiations/:id/zopa` | Deterministic overlap (or no-deal with the gap named) |
| POST | `/negotiations/:id/proposals` | propose / counter / accept / reject |
| GET | `/negotiations/:id/term-sheet` | Agreed terms in plain language, chain cited by digest |
| POST | `/negotiations/:id/confirm` | A side confirms in writing; both → `agreed` |
| GET | `/negotiations/:id/verify` | Re-verify the whole chain from digests |
| GET | `/negotiations/:id/envelopes/:digest` | One envelope (403 for position envelopes) |
| POST | `/voice/call` | Voice call via the Twilio caller worker (opted-in parties only) |
| GET | `/voice/status/:sid` | Call status |
| POST | `/voice/inbound` | Twilio inbound-call webhook → TwiML |
| POST | `/voice/sms` | Always 503 — SMS blocked (A2P 10DLC, see below) |

## Twilio voice

Calls go through the `verity-twilio-caller` worker (`https://twilio.dreamnet.ink`, Brandon's number +1 (561) 765-6601). This service never holds Twilio credentials: the caller worker holds them, and this service authenticates with the `TWILIO_CALLER_KEY` worker secret.

Set it after first deploy (stdin redirect only — never print the key, never put it in code):

```sh
cd ~/workspace/dreamnet/dreamterms-v01
python3 ~/workspace/dreamnet/cf-unused/run_cf.py wrangler secret put TWILIO_CALLER_KEY < ~/workspace/dreamnet/twilio-caller/.caller-key
```

Caller-worker contract: `POST /call { to, message }` (Bearer key) speaks the message and gathers one digit; `GET /call/<sid>` reads status; `GET /health` is unauthenticated.

**Rules:** no real call to anyone but Brandon without his explicit go on the exact message + recipient. Product flows call only users who opted in — here, opt-in means the party gave a contact phone in the negotiation, and the call is about that negotiation only. `POST /voice/call` enforces this server-side: the recipient must be a party contact on file for that negotiation, or Brandon (+15613378933). Anything else is 403.

**SMS is blocked:** Twilio error 30034 — the +1 long code is not attached to an approved A2P 10DLC campaign. Fix is in the Twilio console (Brand + Campaign registration), which is Brandon's console job. `POST /voice/sms` returns 503 and never attempts a send. Voice calls are not affected.

**Inbound calls:** `POST /voice/inbound` accepts Twilio's webhook form and returns TwiML. Pointing Twilio's voice webhook at it is a console step for Brandon.

## Develop

```sh
npm install
npm test            # node tests: envelope round-trip, tamper detection, ZOPA, stale-voiding, walk-away privacy, mastery grading
npm run dev         # wrangler dev --local, KV emulated locally
npm run deploy      # wrangler deploy (via run_cf.py for the stored credential)
```

## Deploy

```sh
cd ~/workspace/dreamnet/dreamterms-v01
python3 ~/workspace/dreamnet/cf-unused/run_cf.py wrangler deploy
```

KV namespace `dreamterms-kv` is already created and bound in `wrangler.toml`. Never add a `[vars]` section to `wrangler.toml` — deploys sync `[vars]` and delete remote vars not present locally (this wiped a Twilio SID once). Secrets only via `wrangler secret put`.
