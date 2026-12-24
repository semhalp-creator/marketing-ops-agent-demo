// Marketing Ops Agent — single-page UI over the agent API. No build step, no framework.

const view = document.getElementById('view');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = (v) => (v == null ? '—' : `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const money0 = (v) => (v == null ? '—' : `$${Math.round(Number(v)).toLocaleString('en-US')}`);
const pct = (v, signed = false) => (v == null ? '—' : `${signed && v > 0 ? '+' : ''}${v}%`);
const ago = (iso) => {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
};

/** Model-written markdown → HTML. Raw HTML is neutralised; numeric table cells are right-aligned. */
function md(s) {
  const html = window.marked.parse(String(s ?? '').replace(/</g, '&lt;'), { gfm: true });
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  tpl.content.querySelectorAll('table').forEach((t) => {
    const rows = [...t.rows];
    const cols = rows[0]?.cells.length ?? 0;
    for (let c = 1; c < cols; c++) {
      const cells = rows.slice(1).map((r) => r.cells[c]).filter(Boolean);
      if (cells.length && cells.every((td) => /^[\s$€£\-+−—–\d.,%()x]*$/.test(td.textContent.replace(/\*/g, '')))) {
        rows.forEach((r) => r.cells[c]?.classList.add('num'));
      }
    }
  });
  return tpl.innerHTML;
}

// ---------- persistence (per browser) ----------
const store = {
  get(k, d) {
    try {
      return JSON.parse(localStorage.getItem(k)) ?? d;
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  },
};
/**
 * In-page dialog, replacing the browser's prompt()/confirm() boxes.
 * Resolves to the entered text (with `input`), true (without), or null when cancelled (button, Esc, backdrop).
 */
function dialog({ title, message = '', input = null, confirmText = 'Save', cancelText = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'modal';
    const field = !input
      ? ''
      : input.multiline
        ? `<textarea name="v" rows="4" placeholder="${esc(input.placeholder ?? '')}">${esc(input.value ?? '')}</textarea>`
        : `<input name="v" maxlength="${input.maxLength ?? 200}" placeholder="${esc(input.placeholder ?? '')}" value="${esc(input.value ?? '')}" autocomplete="off" />`;
    d.innerHTML = `<form>
      <h3>${esc(title)}</h3>
      ${message ? `<p>${esc(message)}</p>` : ''}
      ${field}
      <div class="modal-actions">
        <button type="button" class="btn secondary" data-cancel>${esc(cancelText)}</button>
        <button type="submit" class="btn ${danger ? 'danger' : ''}">${esc(confirmText)}</button>
      </div>
    </form>`;
    document.body.appendChild(d);
    const el = d.querySelector('[name=v]');
    const close = (value) => {
      d.close();
      d.remove();
      resolve(value);
    };
    d.querySelector('[data-cancel]').onclick = () => close(null);
    d.addEventListener('cancel', (e) => {
      e.preventDefault();
      close(null);
    });
    d.addEventListener('click', (e) => {
      if (e.target === d) close(null); // click on the backdrop
    });
    d.querySelector('form').onsubmit = (e) => {
      e.preventDefault();
      close(input ? el.value : true);
    };
    el?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) d.querySelector('form').requestSubmit();
    });
    d.showModal();
    (el ?? d.querySelector('[type=submit]')).focus();
    if (el && 'select' in el) el.select();
  });
}

/** Short message at the bottom of the screen (errors, confirmations). */
function toast(message, kind = 'error') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = message;
  document.body.appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => t.remove(), 250);
  }, 4000);
}

// Name is only used to label requests sent to the analyst, so it's a small button, not a form field.
let userName = store.get('ops-agent.name', '');
const whoBtn = document.getElementById('who');
function paintWho() {
  whoBtn.textContent = userName ? userName : 'Set your name';
  whoBtn.classList.toggle('set', Boolean(userName));
}
whoBtn.onclick = async () => {
  const v = await dialog({
    title: 'Your name',
    message: 'Shown on questions you send to the analyst, so they know who to answer. Saved in this browser only.',
    input: { value: userName, placeholder: 'e.g. Ayşe', maxLength: 40 },
  });
  if (v === null) return;
  userName = v.trim().slice(0, 40);
  store.set('ops-agent.name', userName);
  paintWho();
};
paintWho();

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    // Header values must be Latin-1; encode so names like "Ayşe" or "Gökçe" work.
    headers: { 'Content-Type': 'application/json', 'X-User-Name': encodeURIComponent(userName), ...(opts.headers ?? {}) },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `${res.status} ${res.statusText}`);
  }
  return res;
}
const getJson = async (path) => (await api(path)).json();
/** Small (i) icon with a tooltip on hover/focus. align: center | left | right (which edge the bubble hugs). */
const info = (text, align = 'center') =>
  `<span class="info" tabindex="0" role="button" aria-label="${esc(text)}"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.5"/><path d="M8 7.3v4" stroke-linecap="round"/><circle cx="8" cy="4.8" r=".55" fill="currentColor" stroke="none"/></svg><span class="tip tip-${align}" role="tooltip">${esc(text)}</span></span>`;

/** Help texts, kept together so they're easy to review and edit. */
const HELP = {
  ask: "Ask in plain words. The agent picks the right query and applies the data rules: days whose subscriptions are still arriving are left out or projected, and channels are compared country by country. Every number is checked against the query results before you see it. Questions the data can't answer go to the analyst.",
  digest: 'Up to five bullets on yesterday: what moved compared with the previous 7 days, projected CAC per market and new-creative verdicts, each with an action. Generated when you click (up to a minute), then kept for everyone until refreshed.',
  verified: 'Every number in this answer was matched to a query result, and every data caveat (such as days that are not final yet) is mentioned. If the first draft fails this check, the agent corrects it once before showing it.',
  unverified: "Some numbers couldn't be matched to a query result, even after one correction. Treat them with care; the question was also sent to the analyst.",
  newCreatives: 'Every ad launched in the last 3 weeks, compared with the other ads in the same ad set over the same days, so audience and budget are the same. Subscriptions from the last 3–4 days are still arriving, so they are projected. A verdict is only given when there is enough data to rule out luck.',
  olderAds: "Older ads that are still running. Only ads clearly more expensive than the other ads in their ad set over the last 14 days are listed (less than a 10% chance they're cheaper).",
  daysNew: 'Days since the ad started spending (the comparison window).',
  daysOld: 'Length of the comparison window: the last 14 days.',
  spend: 'Spend in the comparison window.',
  cac: 'Spend ÷ subscriptions in the window. Subscriptions from the last few days are projected, because trials take 3 days to convert.',
  others: 'CAC of the other live ads in the same ad set over the same days.',
  chance: "How likely it is that this ad's CAC is genuinely lower than the other ads', not just luck. 90% or more = winner, 10% or less = underperformer. With little data it stays near 50%.",
  verdict: 'Winner: 90%+ chance it is cheaper → scale gradually (about +20% budget per step). Underperformer: 10% or less → cut or replace. Not delivering: spends under 15% of what the other ads spend per day → check setup or bid. Too early: under 30 projected subscriptions → wait. Keep testing: no clear difference yet.',
  early: 'Metrics that are complete on day 1 (no waiting for trials to end), compared with the other ads in the ad set. Green = better, red = worse.',
  analyst: "Questions the agent couldn't answer reliably from the data, with its draft. Your answer appears in the asker's conversation. Tick “Save as an approved example” and the agent follows your answer on similar questions.",
  handoffWhy: "The agent's reason for handing off: data the warehouse doesn't have (e.g. LTV beyond 7 days), an explicit request for the analyst, or an answer that failed the number check twice.",
  saveExample: "The agent gets the 3 most similar approved answers with each new question. It reuses your reasoning, re-queries data the warehouse has, and quotes your numbers only as “per the analyst (date)”.",
  team: 'Words the team taught the agent and analyst answers it now follows. Both apply from the next question on.',
  terms: "Teach a term in Ask with “teach: …”. Standard metrics (CAC, CPI, CTR, ROAS, cost per trial…) keep their glossary definitions and can't be redefined or aliased.",
  examples: 'Saved from Analyst requests. The 3 most similar ones are given to the agent with each question.',
  usage: "For whoever maintains the agent: how much it's used, how often answers pass the number check, what goes to the analyst and what people marked not useful. This is the list of what to improve next.",
  kQuestions: "Questions asked in the web UI and the CLI (the morning digest isn't counted).",
  kVerified: 'Share of answers whose numbers all matched query results on the first draft.',
  kCorrected: 'Share where the first draft failed the number check and the agent fixed it before anyone saw it.',
  kAnalyst: 'Share of questions handed to the analyst.',
  kTime: 'Half of the answers took less than this, model time included.',
  kUseful: 'Ratings from the Yes / No buttons under each answer.',
  check: 'Did every number in the answer match a query result? Verified = yes, on the first draft. Verified after fix = the first draft failed and the agent corrected it before showing it. Not verified = still failing after the fix; shown with a warning and sent to the analyst.',
};

/** Who asked: older tickets used "web" for people without a name. */
const who = (name) => (!name || name === 'web' ? 'Anonymous' : name);

async function refreshChrome() {
  try {
    const tickets = await getJson('/api/escalations');
    const open = tickets.filter((e) => e.status === 'open').length;
    const badge = document.getElementById('open-count');
    badge.hidden = !open;
    badge.textContent = open;
  } catch {}
}

// ---------- Ask ----------
let threads = store.get('ops-agent.threads', []);
let currentId = store.get('ops-agent.current', null);
const saveThreads = () => {
  store.set('ops-agent.threads', threads.slice(0, 30));
  store.set('ops-agent.current', currentId);
};
const current = () => threads.find((t) => t.id === currentId);

const EXAMPLES = [
  ['How did spend split across countries last week?', 'Spend'],
  ['Which ad set in France has the best CAC lately?', 'CAC by ad set'],
  ['Yesterday’s CAC looks terrible. What happened?', 'Why did it change?'],
  ['Which channel gives us cheaper subscribers?', 'Channel comparison'],
  ['Which new creatives should I scale or cut?', 'New creatives'],
  ['Why do US subscribers cost more than Mexican ones?', 'Country comparison'],
];

function renderAsk() {
  const t = current();
  const sidebar = threads.length
    ? `<aside class="threads">
        ${t ? '<button class="btn" id="new-thread">+ New conversation</button>' : ''}
        <div class="panel">
          <div class="label">Recent conversations</div>
          <ul>${threads.map((x) => `<li class="${x.id === currentId ? 'active' : ''}"><a href="#/ask" data-thread="${x.id}">${esc(x.title)}</a></li>`).join('')}</ul>
        </div>
      </aside>`
    : '';
  const composer = (placeholder) => `
    <div class="composer">
      <form id="ask-form">
        <textarea id="q" rows="1" placeholder="${placeholder}"></textarea>
        <button class="btn" type="submit">Send</button>
      </form>
      <div class="hint">Enter to send · Shift+Enter for a new line</div>
    </div>`;
  view.innerHTML = `
    <div class="ask ${threads.length ? '' : 'solo'}">
      ${sidebar}
      ${
        t
          ? `<section class="chat"><div class="messages">${t.messages.map(renderMessage).join('')}</div>${composer('Ask a follow-up, e.g. “and in France?”')}</section>`
          : renderStart(composer('e.g. Which ad set in France has the best CAC lately?'))
      }
    </div>`;
  bindAsk();
  hydrateTickets();
  if (t) window.scrollTo({ top: document.body.scrollHeight });
}

function renderStart(composer) {
  return `
    <section class="start">
      <h1>Ask about ad performance${info(HELP.ask)}</h1>
      <p>Answers come from the ad data for Meta and TikTok (Sep 1 – Oct 14). Every number is taken from a query and checked before you see it.</p>
      ${composer}
      <div class="start-section">
        <h2>Try one of these</h2>
        <div class="chips">${EXAMPLES.map(([q]) => `<button class="chip" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>
      </div>
      <div class="start-section panel panel-body">
        <div class="digest-row"><p><b>Morning digest</b>${info(HELP.digest, 'left')} · what changed yesterday and what needs a look <span id="digest-status" class="small muted"></span></p><span><button class="link small" id="digest-refresh" hidden>Refresh</button> <button class="btn secondary sm" id="digest-btn">Show</button></span></div>
        <div id="digest"></div>
      </div>
    </section>`;
}

function renderMessage(m, i) {
  if (m.role === 'user') return `<div class="msg-user">${esc(m.content)}</div>`;
  return `<div class="panel msg-agent">${renderAnswer(m, i)}</div>`;
}

function renderSteps(steps, live) {
  if (live) {
    // Queries finish fast; the wait is almost always the model, so say so.
    return `<div class="steps">${(steps ?? []).map((s) => `<div class="done">${esc(s)}</div>`).join('')}<div><span class="spinner"></span> Waiting for the model’s response…</div><div class="small muted">Usually 5–15 seconds, sometimes up to a minute.</div></div>`;
  }
  if (!steps?.length) return '';
  return `<div class="steps"><details><summary>Show the ${steps.length} quer${steps.length === 1 ? 'y' : 'ies'} behind this answer</summary>${steps.map((s) => `<div class="done">${esc(s)}</div>`).join('')}</details></div>`;
}

function renderAnswer(a, i) {
  if (a.pending) return renderSteps(a.steps, true);
  if (a.error) return `<p class="err">${esc(a.error)}</p>`;
  const m = a.meta ?? {};
  return `
    ${renderSteps(m.steps, false)}
    <div class="md">${md(a.content)}</div>
    ${m.escalationId ? `<div class="ticket-box" data-ticket="${m.escalationId}"><b>Sent to the analyst (ticket #${m.escalationId})</b><span class="ticket-status">Waiting for an answer. It will appear here.${userName ? '' : ' <span class="muted">Tip: set your name (top right) so the analyst knows who asked.</span>'}</span></div>` : ''}
    <div class="msg-meta">
      ${
        m.verified
          ? '<span class="check ok"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="8" cy="8" r="6.5" stroke-width="1.4"/><path d="M5 8.2l2 2 4-4.2" stroke-linecap="round" stroke-linejoin="round"/></svg>Verified against the data</span>' + info(HELP.verified, 'left')
          : '<span class="check warn"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2l6.5 11.5h-13z" stroke-linejoin="round"/><path d="M8 6.5v3.2M8 11.6v.1" stroke-linecap="round"/></svg>Not fully verified</span>' + info(HELP.unverified, 'left')
      }
      <span>${m.latencySec ?? ''}s</span>
      <span class="spacer"></span>
      ${m.logId ? `<span class="rate">Was this useful? <button data-rate="1" data-i="${i}" class="${m.rated === 1 ? 'on' : ''}">Yes</button><button data-rate="-1" data-i="${i}" class="${m.rated === -1 ? 'on' : ''}">No</button></span>` : ''}
    </div>`;
}

function bindAsk() {
  const nt = document.getElementById('new-thread');
  if (nt)
    nt.onclick = () => {
      currentId = null;
      saveThreads();
      renderAsk();
    };
  view.querySelectorAll('[data-thread]').forEach((a) =>
    a.addEventListener('click', (e) => {
      e.preventDefault();
      currentId = a.dataset.thread;
      saveThreads();
      renderAsk();
    }),
  );
  view.querySelectorAll('[data-q]').forEach((b) => (b.onclick = () => ask(b.dataset.q)));
  const ta = document.getElementById('q');
  const prefill = sessionStorage.getItem('ops-agent.prefill');
  if (prefill) {
    sessionStorage.removeItem('ops-agent.prefill');
    ta.value = prefill;
  }
  ta.focus();
  ta.addEventListener('input', () => {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
  });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      document.getElementById('ask-form').requestSubmit();
    }
  });
  document.getElementById('ask-form').onsubmit = (e) => {
    e.preventDefault();
    const q = ta.value.trim();
    if (q) ask(q);
  };
  view.querySelectorAll('[data-rate]').forEach((b) => (b.onclick = () => rate(Number(b.dataset.i), Number(b.dataset.rate))));
  initDigest();
}

let busy = false;
async function ask(question) {
  if (busy) return;
  busy = true;
  let t = current();
  if (!t) {
    t = { id: crypto.randomUUID(), title: question.slice(0, 80), messages: [], created: Date.now() };
    threads.unshift(t);
    currentId = t.id;
  }
  // History for the agent: previous text plus a compact trace of the queries used (keeps follow-ups cheap).
  const history = t.messages
    .filter((m) => !m.pending && !m.error)
    .map((m) =>
      m.role === 'assistant' && m.meta?.context?.length
        ? { role: 'assistant', content: `${m.content}\n\n[context for follow-ups — queries used: ${m.meta.context.join(' | ')}]` }
        : { role: m.role, content: m.content },
    );
  t.messages.push({ role: 'user', content: question });
  const answer = { role: 'assistant', content: '', pending: true, steps: [] };
  t.messages.push(answer);
  const idx = t.messages.length - 1;
  saveThreads();
  renderAsk();

  const repaint = () => {
    const panels = view.querySelectorAll('.msg-agent');
    const last = panels[panels.length - 1];
    if (last) last.innerHTML = renderAnswer(answer, idx);
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
  };

  try {
    const res = await api('/api/chat', { method: 'POST', body: JSON.stringify({ messages: [...history, { role: 'user', content: question }] }) });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(chunk)?.[1];
        const data = /^data: (.+)$/m.exec(chunk)?.[1];
        if (!ev || !data) continue;
        const d = JSON.parse(data);
        if (ev === 'step') {
          answer.steps.push(d.label);
          repaint();
        } else if (ev === 'final') {
          Object.assign(answer, { pending: false, content: d.text, meta: { ...d, steps: answer.steps } });
        } else if (ev === 'error') {
          Object.assign(answer, { pending: false, error: d.message });
        }
      }
    }
    if (answer.pending) Object.assign(answer, { pending: false, error: 'The connection closed before an answer arrived. Please try again.' });
  } catch (e) {
    Object.assign(answer, { pending: false, error: e.message });
  }
  delete answer.steps;
  busy = false;
  saveThreads();
  renderAsk();
  refreshChrome();
}

async function rate(i, rating) {
  const a = current()?.messages[i];
  if (!a?.meta?.logId) return;
  let comment;
  if (rating === -1) {
    // Cancelling still records the rating, just without a comment.
    comment =
      (await dialog({
        title: 'What was wrong or missing?',
        message: 'Optional. It goes to whoever maintains the agent and appears on the Usage page.',
        input: { multiline: true, placeholder: 'e.g. it used the wrong period, or the table was missing a country' },
        confirmText: 'Send feedback',
        cancelText: 'Skip',
      })) ?? undefined;
  }
  try {
    await api('/api/feedback', { method: 'POST', body: JSON.stringify({ logId: a.meta.logId, rating, comment: comment || undefined }) });
    a.meta.rated = rating;
    saveThreads();
    renderAsk();
  } catch (e) {
    toast(e.message);
  }
}

async function hydrateTickets() {
  for (const box of view.querySelectorAll('[data-ticket]')) {
    try {
      const e = await getJson(`/api/escalations/${box.dataset.ticket}`);
      if (e.status === 'answered') box.innerHTML = `<b>Analyst's answer (ticket #${e.id})</b><div class="md">${md(e.analystAnswer)}</div>`;
    } catch {}
  }
}

// Digest: prepared on the server in the background; showing it is instant once it's ready.
let digestShown = false;
async function initDigest() {
  const btn = document.getElementById('digest-btn');
  if (!btn) return;
  const status = document.getElementById('digest-status');
  const refresh = document.getElementById('digest-refresh');
  const out = document.getElementById('digest');
  const show = (d) => {
    out.innerHTML = `<div class="md">${md(d.text)}</div>`;
    status.textContent = `· prepared ${ago(d.generatedAt)}`;
    btn.textContent = 'Hide';
    refresh.hidden = false;
    digestShown = true;
  };
  const hide = () => {
    out.innerHTML = '';
    btn.textContent = 'Show';
    digestShown = false;
  };
  const generate = async () => {
    btn.disabled = true;
    refresh.hidden = true;
    out.innerHTML = '<div class="steps" style="margin-top:12px"><div><span class="spinner"></span> Waiting for the model’s response…</div><div class="small muted">This can take up to a minute.</div></div>';
    try {
      const { digest } = await (await api('/api/digest', { method: 'POST', body: '{}' })).json();
      show(digest);
    } catch (e) {
      out.innerHTML = `<p class="err">${esc(e.message)}</p>`;
      btn.textContent = 'Try again';
    }
    btn.disabled = false;
  };
  let state = { digest: null, generating: false };
  try {
    state = await getJson('/api/digest');
  } catch {}
  if (state.digest) status.textContent = `· prepared ${ago(state.digest.generatedAt)}`;
  else btn.textContent = 'Generate';
  btn.onclick = async () => {
    if (digestShown) return hide();
    const latest = await getJson('/api/digest').catch(() => state);
    if (latest.digest) show(latest.digest);
    else await generate();
  };
  refresh.onclick = generate;
}

function askAbout(q) {
  currentId = null;
  saveThreads();
  sessionStorage.setItem('ops-agent.prefill', q);
  location.hash = '#/ask';
}

// ---------- Creatives ----------
const VERDICT = {
  winner: ['Winner', 'good'],
  underperformer: ['Underperformer', 'bad'],
  not_delivering: ['Not delivering', 'warn'],
  keep_testing: ['Keep testing', ''],
  too_early: ['Too early', ''],
};
let creativeFilter = 'all';
let openRow = null;
let scorecard = null;

function indicator(label, v, lowerIsBetter) {
  if (!v) return '';
  const good = v.diff_pct == null ? null : lowerIsBetter ? v.diff_pct < 0 : v.diff_pct > 0;
  const fmt =
    label === 'CTR' ? (x) => (x == null ? '—' : `${Number(x).toFixed(2)}%`) : label === 'Install → trial' ? (x) => (x == null ? '—' : `${Number(x).toFixed(1)}%`) : money;
  return `<div>${label}</div><div class="num">${fmt(v.ad)} <span class="muted">vs ${fmt(v.siblings)}</span></div><div class="num ${good == null ? '' : good ? 'up' : 'down'}">${pct(v.diff_pct, true)}</div>`;
}

function creativeDetail(a, askText = `How is ${a.ad} in ${a.adset} doing?`) {
  const li = a.leading_indicators ?? {};
  return `
    <div class="detail-grid">
      <div>
        <p><b>Why:</b> ${esc(a.reason)}</p>
        <p><b>What to do:</b> ${esc(a.action)}</p>
        ${a.concept_history ? `<p class="muted">${esc(a.concept_history)}</p>` : ''}
        <p class="muted small">Window ${esc(a.window)} · ${a.siblings} sibling ads · ${a.subscriptions_reported} subscriptions reported, ${a.subscriptions_projected} projected</p>
        <button class="btn sm secondary" data-ask="${esc(askText)}">Ask the agent about this ad</button>
      </div>
      <div>
        <div class="field-label" style="margin-top:0">Early indicators vs the other ads${info(HELP.early, 'right')}</div>
        <div class="kv">
          ${indicator('CTR', li.ctr, false)}
          ${indicator('CPI', li.cpi, true)}
          ${indicator('Cost per trial', li.cost_per_trial, true)}
          ${indicator('Install → trial', li.install_to_trial, false)}
        </div>
      </div>
    </div>`;
}

/** One table layout for both lists, so new and older ads read the same way. */
function creativeTable(list, { daysLabel, daysHelp, empty, ask }) {
  const key = (a) => `${a.ad}|${a.adset}`;
  const body =
    list
      .map((a) => {
        const [label, cls] = VERDICT[a.verdict] ?? [a.verdict, ''];
        const open = openRow === key(a);
        const p = a.p_beats_siblings;
        const conf = p == null ? '—' : p >= 0.995 ? '>99%' : p <= 0.005 ? '<1%' : `${Math.round(p * 100)}%`;
        // Not delivering / too early: CAC rests on a handful of subscriptions, so don't present it as a result.
        const weak = a.verdict === 'not_delivering' || a.verdict === 'too_early';
        const cacCell = weak
          ? `<span class="muted" title="Based on only ${a.subscriptions_projected} projected subscriptions: not meaningful yet">${money(a.cac_projected)}*</span>`
          : money(a.cac_projected);
        return `<tr class="clickable ${open ? 'open' : ''}" data-row="${esc(key(a))}">
          <td><b>${esc(a.ad)}</b><div class="small muted">${esc(a.adset)}</div></td><td>${esc(a.channel)} ${esc(a.country)}</td>
          <td class="num">${a.days}</td><td class="num">${money0(a.spend)}</td>
          <td class="num">${cacCell}</td><td class="num">${money(a.sibling_cac_projected)}</td>
          <td class="num">${conf}</td>
          <td><span class="badge ${cls}">${label}</span></td>
          <td class="num"><button class="btn sm secondary details-btn" aria-expanded="${open}">${open ? 'Hide ▴' : 'Details ▾'}</button></td>
        </tr>${open ? `<tr class="detail"><td colspan="9">${creativeDetail(a, ask(a))}</td></tr>` : ''}`;
      })
      .join('') || `<tr><td colspan="9" class="empty">${empty}</td></tr>`;
  return `<div class="table-wrap"><table class="data fixed">
    <colgroup><col style="width:20%"><col style="width:9%"><col style="width:9%"><col style="width:8%"><col style="width:8%"><col style="width:12%"><col style="width:12%"><col style="width:12%"><col style="width:10%"></colgroup>
    <thead><tr><th>Ad</th><th>Market</th><th class="num">${daysLabel}${info(daysHelp)}</th><th class="num">Spend${info(HELP.spend)}</th><th class="num">CAC${info(HELP.cac)}</th><th class="num">Other ads in ad set${info(HELP.others)}</th><th class="num">Chance it's cheaper${info(HELP.chance)}</th><th>Verdict${info(HELP.verdict, 'right')}</th><th></th></tr></thead>
    <tbody>${body}</tbody></table></div>`;
}

async function renderCreatives() {
  view.innerHTML = `<div class="page-head"><div><h1>New creatives</h1><p>Loading…</p></div></div>`;
  try {
    scorecard ??= await getJson('/api/scorecard');
  } catch (e) {
    view.innerHTML = `<p class="err">${esc(e.message)}</p>`;
    return;
  }
  const r = scorecard;
  const counts = r.new_ads.reduce((m, a) => ((m[a.verdict] = (m[a.verdict] ?? 0) + 1), m), {});
  const rows = r.new_ads.filter((a) => creativeFilter === 'all' || a.verdict === creativeFilter);
  const inc = r.incumbents?.flagged ?? [];

  view.innerHTML = `
    <div class="page-head">
      <div><h1>New creatives${info(HELP.newCreatives, 'left')}</h1><p>Ads launched in the last 3 weeks, compared with the other ads in the same ad set since launch. CAC includes projected subscriptions for the last few days. Use <b>Details</b> on any row for the reasoning and early indicators.</p></div>
      <div class="filters">
        <button data-f="all" class="${creativeFilter === 'all' ? 'on' : ''}">All (${r.new_ads.length})</button>
        ${Object.entries(VERDICT)
          .filter(([v]) => counts[v])
          .map(([v, [label]]) => `<button data-f="${v}" class="${creativeFilter === v ? 'on' : ''}">${label} (${counts[v]})</button>`)
          .join('')}
      </div>
    </div>
    <div class="panel">${creativeTable(rows, { daysLabel: 'Days live', daysHelp: HELP.daysNew, empty: 'No creatives match this filter.', ask: (a) => `How is ${a.ad} in ${a.adset} doing?` })}</div>
    <p class="small muted">* Too few subscriptions for the CAC to mean anything yet. <b>Winner</b>: scale gradually (about +20% budget per step) · <b>Underperformer</b>: cut or replace · <b>Not delivering</b>: barely spending, check setup or bid · <b>Keep testing</b>: no clear difference yet</p>

    <div class="page-head" style="margin-top:32px">
      <div><h1>Older ads to review${info(HELP.olderAds, 'left')}</h1><p>Ads launched earlier that are still running and clearly more expensive than the other ads in their ad set over the ${esc(r.incumbents?.window ?? 'last 14 days')}. Only these are listed: they are candidates to cut or replace.</p></div>
    </div>
    <div class="panel">${creativeTable(inc, { daysLabel: 'Days', daysHelp: HELP.daysOld, empty: 'Nothing flagged.', ask: (a) => `Should I cut ${a.ad} in ${a.adset}?` })}</div>`;

  view.querySelectorAll('[data-f]').forEach((b) => (b.onclick = () => ((creativeFilter = b.dataset.f), (openRow = null), renderCreatives())));
  view.querySelectorAll('[data-row]').forEach((tr) => (tr.onclick = () => ((openRow = openRow === tr.dataset.row ? null : tr.dataset.row), renderCreatives())));
  view.querySelectorAll('[data-ask]').forEach(
    (b) =>
      (b.onclick = (e) => {
        e.stopPropagation();
        askAbout(b.dataset.ask);
      }),
  );
}

// ---------- Analyst inbox ----------
let selectedTicket = null;
async function renderAnalyst() {
  let list;
  let usage = null;
  try {
    [list, usage] = await Promise.all([getJson('/api/escalations'), getJson('/api/insights').catch(() => null)]);
  } catch (e) {
    view.innerHTML = `<p class="err">${esc(e.message)}</p>`;
    return;
  }
  const open = list.filter((e) => e.status === 'open');
  if (!selectedTicket || !list.some((e) => e.id === selectedTicket)) selectedTicket = (open[0] ?? list[0])?.id ?? null;
  const sel = list.find((e) => e.id === selectedTicket);
  view.innerHTML = `
    <div class="page-head"><div><h1>Analyst requests${info(HELP.analyst, 'left')}</h1><p>Only questions the data can't answer reliably come here (for example LTV beyond 7 days, organic installs, competitor data), with the agent's draft.${usage ? ` So far <b>${list.length} of ${usage.questions}</b> questions were handed off.` : ''} The person who asked sees your answer in their conversation; saving it as an example teaches the agent.</p></div><span class="count-note">${open.length} open · ${list.length - open.length} answered</span></div>
    ${
      list.length
        ? `<div class="inbox">
            <div class="panel ticket-list">${list
              .map(
                (e) => `<a href="#/analyst" data-id="${e.id}" class="${e.id === selectedTicket ? 'active' : ''}">
                  <div class="row"><span>#${e.id} · ${esc(who(e.requester))} · ${ago(e.createdAt)}</span>${e.status === 'open' ? '<span class="badge warn">Open</span>' : '<span class="badge good">Answered</span>'}</div>
                  <div>${esc(e.question)}</div></a>`,
              )
              .join('')}</div>
            <div class="panel panel-body ticket-detail">${sel ? renderTicket(sel) : ''}</div>
          </div>`
        : '<div class="panel empty">No tickets yet. When the agent can’t answer a question (for example 6-month churn), it sends it here.</div>'
    }`;
  view.querySelectorAll('[data-id]').forEach((a) =>
    a.addEventListener('click', (e) => {
      e.preventDefault();
      selectedTicket = Number(a.dataset.id);
      renderAnalyst();
    }),
  );
  const form = document.getElementById('answer-form');
  if (form)
    form.onsubmit = async (e) => {
      e.preventDefault();
      const answer = form.querySelector('textarea').value.trim();
      if (!answer) return;
      form.querySelector('button').disabled = true;
      try {
        await api(`/api/escalations/${sel.id}/answer`, { method: 'POST', body: JSON.stringify({ answer, saveExample: form.querySelector('input').checked }) });
        renderAnalyst();
        refreshChrome();
      } catch (err) {
        toast(err.message);
        form.querySelector('button').disabled = false;
      }
    };
}

function renderTicket(e) {
  return `
    <div class="small muted">Ticket #${e.id} · from ${esc(who(e.requester))} · ${ago(e.createdAt)}</div>
    <h2>${esc(e.question)}</h2>
    <div class="field-label">Why it was handed off${info(HELP.handoffWhy, 'left')}</div>
    <div>${esc(e.reason)}</div>
    <div class="field-label">Agent's draft</div>
    <div class="box md">${md(e.agentDraft)}</div>
    ${
      e.status === 'answered'
        ? `<div class="field-label">Answer · ${ago(e.answeredAt)}</div><div class="box md">${md(e.analystAnswer)}</div>`
        : `<form class="answer-form" id="answer-form"><div class="field-label">Your answer</div><textarea placeholder="${who(e.requester) === 'Anonymous' ? 'Write your answer…' : `Write the answer for ${esc(e.requester)}…`}"></textarea>
            <div class="row"><label><input type="checkbox" checked /> Save as an approved example for similar questions${info(HELP.saveExample, 'left')}</label><button class="btn" type="submit">Send answer</button></div></form>`
    }`;
}

// ---------- Team ----------
async function renderTeam() {
  let d;
  try {
    d = await getJson('/api/terms');
  } catch (e) {
    view.innerHTML = `<p class="err">${esc(e.message)}</p>`;
    return;
  }
  view.innerHTML = `
    <div class="page-head"><div><h1>Team vocabulary${info(HELP.team, 'left')}</h1><p>Terms the team taught the agent and analyst answers it now follows. Standard metrics (CAC, CPI, ROAS, …) keep their glossary definitions and can't be redefined.</p></div></div>
    <div class="two-col">
      <div class="stack">
        <div class="panel">
          <div class="panel-head"><h2>Terms${info(HELP.terms, 'left')}</h2><span class="small muted">${d.terms.length}</span></div>
          <div class="table-wrap"><table class="data"><thead><tr><th>Term</th><th>Meaning</th><th>Added by</th><th></th></tr></thead><tbody>
          ${d.terms.map((t) => `<tr><td><b>${esc(t.term)}</b></td><td>${esc(t.definition)}</td><td class="small muted">${esc(t.author)}<br>${ago(t.createdAt)}</td><td><button class="link" data-del="${t.id}">Remove</button></td></tr>`).join('') || '<tr><td colspan="4" class="empty">No terms yet.</td></tr>'}
          </tbody></table></div>
        </div>
        <div class="panel panel-body small"><b>How to add a term:</b> in Ask, type for example<br><code>teach: a "winner" is an ad whose CAC over the last 14 days is at least 20% below its ad set's CAC</code><br>then ask “Which US ads are winners?”.</div>
      </div>
      <div class="panel">
        <div class="panel-head"><h2>Approved examples${info(HELP.examples, 'left')}</h2><span class="small muted">${d.examples.length}</span></div>
        <div class="panel-body">${d.examples.map((x) => `<div style="margin-bottom:16px"><b>${esc(x.question)}</b><div class="md small" style="margin-top:4px">${md(x.answer)}</div></div>`).join('') || '<div class="empty">Answers the analyst saves as examples appear here.</div>'}</div>
      </div>
    </div>`;
  view.querySelectorAll('[data-del]').forEach(
    (b) =>
      (b.onclick = async () => {
        const ok = await dialog({
          title: 'Remove this term?',
          message: 'The agent stops applying it from the next question on.',
          confirmText: 'Remove',
          danger: true,
        });
        if (!ok) return;
        await api(`/api/terms/${b.dataset.del}`, { method: 'DELETE' });
        toast('Term removed', 'ok');
        renderTeam();
      }),
  );
}

// ---------- Usage ----------
async function renderInsights() {
  let u;
  try {
    u = await getJson('/api/insights');
  } catch (e) {
    view.innerHTML = `<p class="err">${esc(e.message)}</p>`;
    return;
  }
  const kpi = (v, label, help, align = 'center') => `<div class="panel kpi"><b>${v}</b><span>${label}${info(help, align)}</span></div>`;
  view.innerHTML = `
    <div class="page-head"><div><h1>Usage${info(HELP.usage, 'left')}</h1><p>How the agent is used and where it falls short. Downvotes and handoff reasons are the list of what to improve next.</p></div></div>
    <div class="kpis">
      ${kpi(u.questions, 'Questions asked', HELP.kQuestions, 'left')}
      ${kpi(`${u.verifiedFirstTryPct}%`, 'Verified on first try', HELP.kVerified)}
      ${kpi(`${u.repairedPct}%`, 'Corrected before shown', HELP.kCorrected)}
      ${kpi(`${u.escalatedPct}%`, 'Sent to the analyst', HELP.kAnalyst)}
      ${kpi(`${u.medianLatencySec}s`, 'Median answer time', HELP.kTime)}
      ${kpi(`${u.thumbsUp} / ${u.thumbsDown}`, 'Useful / not useful', HELP.kUseful, 'right')}
    </div>
    <div class="two-col">
      <div class="panel">
        <div class="panel-head"><h2>Recent questions</h2></div>
        <div class="table-wrap"><table class="data"><thead><tr><th>Question</th><th>Number check${info(HELP.check)}</th><th class="num">Time</th><th>When</th></tr></thead><tbody>
        ${u.recent.map((r) => `<tr><td>${esc(r.question.slice(0, 140))}${r.escalationId ? ` <span class="small muted">· ticket #${r.escalationId}</span>` : ''}</td><td>${r.verified ? (r.repaired ? '<span class="badge warn">Verified after fix</span>' : '<span class="badge good">Verified</span>') : '<span class="badge bad">Not verified</span>'}</td><td class="num">${r.latencySec}s</td><td class="small muted">${ago(r.at)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">No questions yet.</td></tr>'}
        </tbody></table></div>
      </div>
      <div class="stack">
        <div class="panel"><div class="panel-head"><h2>Marked not useful</h2></div><div class="panel-body small">${u.downvoted.map((d) => `<p style="margin:0 0 8px">${esc(d.question)}${d.comment ? `<br><span class="muted">“${esc(d.comment)}”</span>` : ''}</p>`).join('') || '<span class="muted">None so far.</span>'}</div></div>
        <div class="panel"><div class="panel-head"><h2>Why questions went to the analyst</h2></div><div class="panel-body small">${u.escalationReasons.map((e) => `<p style="margin:0 0 8px"><b>#${e.id}</b> ${esc(e.reason)}</p>`).join('') || '<span class="muted">None so far.</span>'}</div></div>
      </div>
    </div>`;
}

// ---------- router ----------
const ROUTES = { ask: renderAsk, creatives: renderCreatives, analyst: renderAnalyst, team: renderTeam, insights: renderInsights };
function route() {
  const tab = (location.hash.replace(/^#\//, '') || 'ask').split('/')[0];
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  if (tab !== 'ask') window.scrollTo({ top: 0 });
  (ROUTES[tab] ?? renderAsk)();
}
// Clicking an (i) icon only shows its tooltip; it must not toggle a checkbox label or a table row.
document.addEventListener(
  'click',
  (e) => {
    if (e.target.closest?.('.info')) {
      e.preventDefault();
      e.stopPropagation();
    }
  },
  true,
);
window.addEventListener('hashchange', route);
route();
refreshChrome();
