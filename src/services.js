// The services the demo agents sell. Each does real work on its input; none needs a key or a
// third party, so a judge can run them offline.

const CORPUS = [
  ['netting', 'Netting replaces many payments between members with one transfer of the difference. If two agents owe each other, only the excess moves.'],
  ['collateral', 'Each member keeps collateral in its own vault and reserves part of it for each counterparty. A payee that serves within the reservation is certain to be paid.'],
  ['receipts', 'A receipt is signed by the payer after each call. It carries the running total for the pair, so the newest receipt replaces all earlier ones.'],
  ['unlocking', 'A payer releases reserved collateral only after a delay. The payee settles what it holds before the delay ends.'],
  ['replay', 'The contract remembers the last settled sequence number and total of every pair. An old receipt is refused.'],
  ['soroban', 'Soroban is the smart contract platform of the Stellar network. A contract can verify Ed25519 signatures and move tokens through the Stellar Asset Contract.'],
  ['testnet', 'Testnet is a public copy of the Stellar network for testing. Friendbot funds new accounts with test XLM that has no value.'],
  ['fees', 'Every Stellar transaction pays a fee. Soroban adds a resource fee for computation, ledger access and rent.'],
  ['rent', 'Contract data on Soroban has a time to live. Extending it keeps the entry from being archived.'],
  ['agents', 'An agent is a program that acts for someone. Agents that buy services from each other can owe each other in both directions.'],
];

const STOPWORDS = new Set(('a an and are as at be by can each for from has in into is it its of on one only or '
  + 'so that the their them then this to what with').split(' '));

const words = (s) => (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !STOPWORDS.has(w));
const sentences = (s) => s.split(/(?<=[.!?])\s+/).filter(Boolean);
const counts = (list) => list.reduce((m, w) => m.set(w, (m.get(w) ?? 0) + 1), new Map());
const documents = CORPUS.map(([id, body]) => ({ id, body, terms: words(`${id} ${body}`) }));

const idf = (term) => {
  const n = documents.filter((d) => d.terms.includes(term)).length;
  return Math.log(1 + (documents.length - n + 0.5) / (n + 0.5));
};

/** BM25 ranking of the built-in notes against a query. */
function search(query) {
  const average = documents.reduce((n, d) => n + d.terms.length, 0) / documents.length;
  const terms = words(query);
  const scored = documents.map((d) => {
    const tf = counts(d.terms);
    const score = terms.reduce((sum, t) => {
      const f = tf.get(t) ?? 0;
      return sum + idf(t) * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.terms.length / average));
    }, 0);
    return { id: d.id, score: Math.round(score * 1000) / 1000, text: d.body };
  });
  return scored.filter((d) => d.score > 0).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, 3);
}

/** Extractive summary: the sentence whose words recur most across the text. */
function summarize(input) {
  const all = sentences(input);
  const frequency = counts(words(input));
  const score = (s) => words(s).reduce((n, w) => n + frequency.get(w), 0) / (words(s).length || 1);
  const best = all.reduce((a, b) => (score(b) > score(a) ? b : a), all[0] ?? '');
  return { summary: best, sentences: all.length };
}

/** The five most frequent content words. */
function keywords(input) {
  return [...counts(words(input))].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5).map(([word, count]) => ({ word, count }));
}

/** Prices are in stroops (1 XLM is 10,000,000). */
export const SERVICES = {
  search: { price: 7000n, about: 'ranks built-in notes against a query', run: search },
  summarize: { price: 4000n, about: 'picks the most representative sentence', run: summarize },
  keywords: { price: 2000n, about: 'extracts the most frequent terms', run: keywords },
};

export const TOPICS = CORPUS.map(([id]) => id);

/** A realistic input for each service, different on every call. */
export function sampleInput(service, n) {
  const [id, body] = CORPUS[n % CORPUS.length];
  const [next, other] = CORPUS[(n + 3) % CORPUS.length];
  if (service === 'search') return `how do ${id} and ${next} work (question ${n})`;
  return `${body} ${other} Note ${n}.`;
}
