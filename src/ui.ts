// DreamTerms v0.1 — minimal single-page UI.
// Runs a negotiation in the browser: mastery eval → create → positions →
// ZOPA → proposals → term sheet → confirm → verify. Voice calls only to
// opted-in party contacts (or Brandon) about that negotiation.

export const UI_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DreamTerms — the agent that finds the terms both sides can say yes to</title>
<style>
body{font-family:system-ui,sans-serif;max-width:900px;margin:0 auto;padding:24px;line-height:1.5;color:#1a1a1a}
h1{font-size:1.6em} h2{font-size:1.2em;border-top:1px solid #ddd;padding-top:16px}
input,select,textarea{width:100%;padding:8px;margin:4px 0 10px;box-sizing:border-box}
button{padding:8px 14px;margin:4px 4px 4px 0;cursor:pointer}
pre{background:#f4f4f4;padding:12px;overflow:auto;white-space:pre-wrap}
.badge{display:inline-block;padding:2px 10px;border-radius:12px;background:#eee;font-weight:600}
.badge.qualified{background:#d4edda}.badge.master{background:#cce5ff}.badge.untrained{background:#f8d7da}
.card{border:1px solid #ddd;border-radius:8px;padding:12px;margin:10px 0}
label{font-weight:600;font-size:.9em}
small{color:#555}
</style>
</head>
<body>
<h1>DreamTerms <small>v0.1</small></h1>
<p>Boardy finds the person; DreamTerms finds the deal. Two-sided negotiation with a receipted chain: private positions, deterministic overlap, proposal loop, signed term sheet.</p>
<p><label>Operator API key (INBOUND_API_KEY — required for mastery evals, creates, positions, proposals, confirms and voice calls; kept in this tab's session storage only, never sent anywhere else) <input id="apiKey" type="password" placeholder="paste once per session"></label></p>
<p>Mastery: <span id="level" class="badge untrained">untrained</span> <span id="levelDetail"></span></p>

<h2>1. Mastery — pass the eval before acting on a real deal</h2>
<div id="mastery"></div>
<button onclick="submitEval()">Submit evaluation</button>
<pre id="evalResult"></pre>

<h2>2. Create a negotiation</h2>
<div class="card">
<label>Title <input id="title" value="Website build — rate and scope"></label>
<label>Party A name <input id="paName" value="Alice (buyer)"></label>
<label>Party A contact phone, E.164, optional — giving it opts them in to voice calls about this negotiation only <input id="paContact" placeholder="+15610000000"></label>
<label>Party B name <input id="pbName" value="Bob (seller)"></label>
<label>Party B contact phone, E.164, optional <input id="pbContact" placeholder="+15610000001"></label>
<button onclick="createNeg()">Create negotiation</button>
<pre id="createOut"></pre>
</div>

<h2>3. Work a negotiation</h2>
<div class="card">
<label>Negotiation ID <input id="negId" placeholder="paste id from step 2"></label>
<button onclick="loadNeg()">Load</button>
<pre id="negOut"></pre>

<h3>Positions (private — walk-away is never shown to the other side)</h3>
<label>Side <select id="posSide"><option value="a">a</option><option value="b">b</option></select></label>
<label>Price min (lowest acceptable, blank = none) <input id="priceMin" type="number" placeholder="900"></label>
<label>Price max (highest acceptable, blank = none) <input id="priceMax" type="number" placeholder="1100"></label>
<label>Must-haves (comma separated) <input id="mustHaves" value="written scope, 2-week delivery"></label>
<label>Terms this side accepts (comma separated) <input id="terms" value="50% deposit, 2 revisions"></label>
<label>Tradeables — item:wants pairs, comma separated <input id="tradeables" placeholder="rush delivery:extra revision"></label>
<label>Deadline <input id="deadline" type="date"></label>
<label>What "good" looks like <input id="good" value="A fair price, delivered on time"></label>
<button onclick="submitPosition()">Submit position</button>
<pre id="posOut"></pre>

<h3>ZOPA — the overlap</h3>
<button onclick="getZopa()">Compute ZOPA</button>
<pre id="zopaOut"></pre>

<h3>Proposals</h3>
<label>Side <select id="propSide"><option value="a">a</option><option value="b">b</option></select></label>
<label>Action <select id="propAction"><option value="propose">propose</option><option value="counter">counter</option><option value="accept">accept</option><option value="reject">reject</option></select></label>
<label>Price <input id="propPrice" type="number" placeholder="1000"></label>
<label>Terms (comma separated) <input id="propTerms" value="50% deposit, 2 revisions"></label>
<label>Note <input id="propNote" placeholder="optional note"></label>
<label>In reply to (proposal digest, for counter) / proposal ID (for accept/reject) <input id="propRef" placeholder="digest"></label>
<button onclick="submitProposal()">Submit proposal action</button>
<pre id="propOut"></pre>

<h3>Term sheet + confirm</h3>
<button onclick="getTermSheet()">Get term sheet</button>
<pre id="tsOut"></pre>
<label>Confirm as side <select id="confirmSide"><option value="a">a</option><option value="b">b</option></select></label>
<button onclick="confirm()">Confirm in writing</button>
<pre id="confirmOut"></pre>

<h3>Verify the chain</h3>
<button onclick="verify()">Verify</button>
<pre id="verifyOut"></pre>

<h3>Voice call (opted-in parties only)</h3>
<label>To (E.164 — must be a party contact on this negotiation, or Brandon) <input id="callTo" placeholder="+15610000000"></label>
<label>Exact message to speak <input id="callMsg" value="Hello, this is DreamTerms with an update on your negotiation."></label>
<button onclick="voiceCall()">Place voice call</button>
<pre id="callOut"></pre>
</div>

<script>
const $ = id => document.getElementById(id);
function apiKey() {
  const v = ($('apiKey') && $('apiKey').value) || sessionStorage.getItem('dt-api-key') || '';
  if (v) sessionStorage.setItem('dt-api-key', v);
  return v;
}
async function api(path, method, body) {
  const headers = { 'content-type': 'application/json' };
  const k = apiKey();
  if (k) headers['Authorization'] = 'Bearer ' + k;
  const r = await fetch(path, { method: method || 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  try { return { status: r.status, data: JSON.parse(t) }; } catch { return { status: r.status, data: t }; }
}
function show(id, obj) { $(id).textContent = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2); }

let scenarios = [];
async function loadMastery() {
  const { data } = await api('/mastery');
  $('level').textContent = data.level;
  $('level').className = 'badge ' + data.level;
  $('levelDetail').textContent = data.record.passedAt ? ('passed ' + data.record.passedAt + ' — score ' + data.record.score + '/' + data.record.total) : 'pass the eval (7/8) to act on a real deal';
  scenarios = data.scenarios;
  $('mastery').innerHTML = '<p><b>Principles</b></p>' + data.principles.map(p => '<p><b>' + p.title + '</b><br>' + p.body + '</p>').join('') +
    '<p><b>Graded scenarios</b></p>' + data.scenarios.map((s, i) =>
      '<div class="card"><p><b>' + (i + 1) + '. ' + s.question + '</b></p>' +
      s.options.map((o, j) => '<label><input type="radio" name="s_' + s.id + '" value="' + j + '"> ' + o + '</label><br>').join('') + '</div>').join('');
}
async function submitEval() {
  const answers = scenarios.map(s => {
    const el = document.querySelector('input[name="s_' + s.id + '"]:checked');
    return { scenarioId: s.id, answer: el ? parseInt(el.value, 10) : -1 };
  });
  const { data } = await api('/mastery/evaluate', 'POST', { answers });
  show('evalResult', data);
  loadMastery();
}
async function createNeg() {
  const { data } = await api('/negotiations', 'POST', {
    title: $('title').value,
    partyA: { name: $('paName').value, contact: $('paContact').value || undefined },
    partyB: { name: $('pbName').value, contact: $('pbContact').value || undefined },
  });
  show('createOut', data);
  if (data.id) $('negId').value = data.id;
}
async function loadNeg() {
  const { data } = await api('/negotiations/' + $('negId').value);
  show('negOut', data);
}
function splitList(v) { return v.split(',').map(s => s.trim()).filter(Boolean); }
async function submitPosition() {
  const tradeables = splitList($('tradeables').value).map(pair => {
    const [item, wants] = pair.split(':').map(s => s.trim());
    return { item: item || '', wants: wants || '' };
  }).filter(t => t.item);
  const { data } = await api('/negotiations/' + $('negId').value + '/positions', 'POST', {
    side: $('posSide').value,
    position: {
      priceMin: $('priceMin').value ? parseFloat($('priceMin').value) : null,
      priceMax: $('priceMax').value ? parseFloat($('priceMax').value) : null,
      mustHaves: splitList($('mustHaves').value),
      terms: splitList($('terms').value),
      tradeables,
      deadline: $('deadline').value || null,
      good: $('good').value,
    },
  });
  show('posOut', data);
}
async function getZopa() {
  const { data } = await api('/negotiations/' + $('negId').value + '/zopa');
  show('zopaOut', data);
}
async function submitProposal() {
  const action = $('propAction').value;
  let body = { side: $('propSide').value, action };
  if (action === 'propose' || action === 'counter') {
    body.terms = { price: $('propPrice').value ? parseFloat($('propPrice').value) : null, terms: splitList($('propTerms').value), note: $('propNote').value };
    if (action === 'counter') body.inReplyTo = $('propRef').value;
  } else {
    body.proposalId = $('propRef').value;
  }
  const { data } = await api('/negotiations/' + $('negId').value + '/proposals', 'POST', body);
  show('propOut', data);
}
async function getTermSheet() {
  const { data } = await api('/negotiations/' + $('negId').value + '/term-sheet');
  show('tsOut', data);
}
async function confirm() {
  const { data } = await api('/negotiations/' + $('negId').value + '/confirm', 'POST', { side: $('confirmSide').value });
  show('confirmOut', data);
}
async function verify() {
  const { data } = await api('/negotiations/' + $('negId').value + '/verify');
  show('verifyOut', data);
}
async function voiceCall() {
  const { data } = await api('/voice/call', 'POST', { to: $('callTo').value, message: $('callMsg').value, negotiationId: $('negId').value });
  show('callOut', data);
}
if ($('apiKey')) $('apiKey').value = sessionStorage.getItem('dt-api-key') || '';
loadMastery();
</script>
</body>
</html>
`;
