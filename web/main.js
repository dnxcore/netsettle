const $ = (id) => document.getElementById(id);
let state = null;
let busy = '';
let drawn = '';

// Every value goes in as a text node, so nothing an agent says can become markup.
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'onclick') node.onclick = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

const xlm = (stroops) => {
  const value = BigInt(stroops);
  const abs = value < 0n ? -value : value;
  const fraction = String(abs % 10_000_000n).padStart(7, '0').replace(/0+$/, '');
  return `${value < 0n ? '−' : ''}${abs / 10_000_000n}${fraction ? `.${fraction}` : ''} XLM`;
};
const link = (path, label) => h('a', { href: `${state.explorer}/${path}`, target: '_blank', rel: 'noreferrer' }, label);
const short = (s) => `${s.slice(0, 6)}…${s.slice(-4)}`;
const agentIndex = (id) => state.agents.findIndex((a) => a.status?.id === id);
const nameOf = (id) => state.agents[agentIndex(id)]?.status.name ?? `member ${id}`;
const table = (id, headings, rows, empty) => $(id).replaceChildren(
  h('tr', {}, headings.map((t) => h('th', {}, t))),
  ...(rows.length ? rows : [h('tr', {}, h('td', { colspan: headings.length, class: 'muted' }, empty))]));

async function send(label, index, action, body = {}) {
  const response = await fetch(`/api/agent/${index}/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${label}: ${data.error}`);
  return data;
}

async function act(label, task) {
  if (busy) return;
  busy = label;
  showError('');
  render();
  try {
    await task();
  } catch (error) {
    showError(error.message);
  } finally {
    busy = '';
    await refresh();
  }
}

function showError(message, source = '') {
  $('error').dataset.source = source;
  $('error').textContent = message;
  $('error').hidden = !message;
}

const button = (label, task, attrs = {}) => {
  const node = h('button', { class: 'small', ...attrs, onclick: () => act(label, task) }, label);
  node.disabled = Boolean(busy);
  return node;
};

function renderTiles() {
  const settled = state.settlements.reduce((n, s) => n + s.calls, 0);
  const made = state.agents.reduce((n, a) => n + (a.status?.made.calls ?? 0), 0);
  const moved = state.pending.transfers.reduce((n, t) => n + BigInt(t.amount), 0n);
  const tile = (value, label) => h('div', { class: 'tile' }, h('b', {}, value), h('span', {}, label));
  $('tiles').replaceChildren(
    tile(String(made), 'paid calls made'),
    tile(String(settled), 'calls settled on chain'),
    tile(String(state.pending.calls), `calls waiting, ${xlm(state.pending.gross)} gross`),
    tile(xlm(moved), `would move, in ${state.pending.transfers.length} transfer(s)`),
  );
}

function renderPending() {
  const { calls, transfers, positions } = state.pending;
  if (!calls) {
    $('pending').replaceChildren(h('span', { class: 'muted' }, 'Nothing is waiting to be settled.'));
    return;
  }
  $('pending').replaceChildren(
    h('div', { class: 'transfers' }, transfers.map((t) => h('div', { class: 'transfer' },
      `${nameOf(t.from)} → ${nameOf(t.to)}  ${xlm(t.amount)}`)),
    transfers.length ? null : h('span', {}, 'The debts cancel out: nothing needs to move.')),
    h('p', {}, 'Net positions: ', Object.entries(positions).map(([id, amount]) => h('span',
      { class: BigInt(amount) < 0n ? 'negative' : 'positive' },
      `${nameOf(Number(id))} ${BigInt(amount) > 0n ? '+' : ''}${xlm(amount)}   `))),
  );
}

function renderAgents() {
  $('agents').replaceChildren(...state.agents.map((agent, index) => {
    const s = agent.status;
    if (!s) return h('div', { class: 'card' }, `${agent.url} is not answering.`);
    const member = state.members.find((m) => m.id === s.id);
    const balance = BigInt(member?.balance ?? 0);
    const locked = BigInt(member?.locked ?? 0);
    const share = (part) => `flex: ${balance ? Number((part * 1000n) / balance) : 0}`;
    const row = (term, value) => [h('dt', {}, term), h('dd', {}, value)];
    return h('div', { class: 'card' },
      h('h3', {}, s.name, h('span', { class: 'muted' }, `member ${s.id}`)),
      h('p', { class: 'muted' }, `sells ${s.service}: ${s.about}, ${xlm(s.price)} per call`),
      h('dl', {},
        row('Calls sold / bought', `${s.served.calls} / ${s.made.calls}`),
        row('Collateral in vault', xlm(balance)),
        row('Locked for peers', xlm(locked)),
        row('Free', xlm(balance - locked))),
      h('div', { class: 'bar', title: 'locked (amber) and free (green)' },
        h('i', { style: share(locked) }), h('i', { style: share(balance - locked) })),
      h('p', {}, link(`account/${s.wallet}`, `wallet ${short(s.wallet)}`), '  ·  ',
        member ? link(`contract/${member.vault}`, `vault ${short(member.vault)}`) : null, '  ',
        balance > locked ? button('Withdraw free', () => send('Withdraw', index, 'withdraw')) : null),
    );
  }));
}

function renderSettlements() {
  table('settlements', ['Time', 'Transaction', 'Receipts verified', 'Calls', 'Gross', 'Moved'],
    [...state.settlements].reverse().map((s) => h('tr', {},
      h('td', {}, new Date(s.at).toLocaleTimeString()),
      h('td', {}, link(`tx/${s.hash}`, short(s.hash))),
      h('td', {}, String(s.receipts)),
      h('td', {}, String(s.calls)),
      h('td', {}, xlm(s.gross)),
      h('td', {}, s.transfers.length
        ? s.transfers.map((t) => h('div', {}, `${nameOf(t.from)} → ${nameOf(t.to)} ${xlm(t.amount)}`))
        : 'nothing: it netted to zero'))),
    'No settlement yet.');
}

function renderLines() {
  const rows = state.lines.filter((l) => BigInt(l.locked) || l.settledSeq || l.unsettledCalls).map((l) => {
    const payer = agentIndex(l.payer);
    let unlock = button('Ask to unlock', () => send('Unlock request', payer, 'unlock', { payee: l.payee }));
    if (l.unlockAt) {
      const wait = l.unlockAt - state.ledger;
      unlock = wait > 0
        ? h('span', { class: 'negative' }, `unlocks in ${wait} ledgers`)
        : button('Release lock', () => send('Release', payer, 'release', { payee: l.payee }));
    } else if (!BigInt(l.locked)) unlock = '';
    return h('tr', {},
      h('td', {}, `${nameOf(l.payer)} → ${nameOf(l.payee)}`),
      h('td', {}, xlm(l.locked)),
      h('td', {}, l.unsettledCalls ? `${xlm(l.owed)} (${l.unsettledCalls} calls)` : '—'),
      h('td', {}, `${xlm(l.settledTotal)} (${l.settledSeq} calls)`),
      h('td', {}, payer >= 0 ? unlock : ''));
  });
  table('lines', ['Payer → payee', 'Locked', 'Owed, not settled', 'Settled so far', 'Release'], rows,
    'No collateral is locked yet.');
}

function renderReceipts() {
  const all = state.agents.flatMap((a) => (a.status?.recent ?? [])
    .filter((r) => r.side === 'sold').map((r) => ({ ...r, seller: a.status.id })))
    .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 15);
  table('receipts', ['Buyer → seller', 'Service', 'Price', 'Call no.', 'Running total', 'Signed receipt'],
    all.map((r) => h('tr', {},
      h('td', {}, `${nameOf(r.peer)} → ${nameOf(r.seller)}`),
      h('td', {}, r.service),
      h('td', {}, xlm(r.price)),
      h('td', {}, String(r.seq)),
      h('td', {}, xlm(r.total)),
      h('td', {}, h('code', { title: r.receipt }, `${r.receipt.slice(96, 112)}…`)))),
    'No calls yet.');
}

function renderLog() {
  const lines = state.agents.flatMap((a) => (a.status?.log ?? []).map((l) => ({ ...l, who: a.status.name })))
    .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 40);
  $('log').replaceChildren(...lines.map(({ at, who, type, tx, reason, stroops }) => h('li', {},
    `${new Date(at).toLocaleTimeString()}  ${who}: ${type}`,
    stroops ? ` ${xlm(stroops)}` : '',
    reason ? ` — ${reason}` : '',
    tx ? [' ', link(`tx/${tx}`, short(tx))] : null)));
}

function render() {
  if (!state) return;
  $('ledger').textContent = `ledger ${state.ledger}`;
  // Redraw only on change, so that buttons and text selections survive a refresh. The ledger
  // number matters to the page only while an unlock is counting down.
  const { ledger, ...rest } = state;
  const next = JSON.stringify([busy, rest, state.lines.some((l) => l.unlockAt) ? ledger : 0]);
  if (next === drawn) return;
  drawn = next;
  $('contract').replaceChildren(link(`contract/${state.contract}`, `contract ${short(state.contract)}`));
  $('busy').textContent = busy ? `${busy}…` : '';
  for (const id of ['run', 'settle-latest', 'settle-all']) $(id).disabled = Boolean(busy);
  renderTiles();
  renderPending();
  renderAgents();
  renderSettlements();
  renderLines();
  renderReceipts();
  renderLog();
}

async function refresh() {
  try {
    const response = await fetch('/api/state');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    state = data;
    if (!busy && $('error').dataset.source === 'refresh') showError('');
    render();
  } catch (error) {
    showError(`Cannot load the state: ${error.message}`, 'refresh');
  }
}

$('run').onclick = () => act('Running paid calls', () => Promise.all(state.agents.map((_, i) => send(
  'Run', i, 'run', { calls: Number($('calls').value) }))));
$('settle-latest').onclick = () => act('Settling', () => send('Settle', 0, 'settle', { mode: 'latest' }));
$('settle-all').onclick = () => act('Settling every receipt', () => send('Settle', 0, 'settle', { mode: 'all' }));

(async function loop() {
  await refresh();
  setTimeout(loop, 2_500);
})();
