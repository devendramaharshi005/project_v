import { contentWords, countTokens } from './tokens.js';

export interface Filing {
  document_id: string;
  name: string;
  cover: string;
}

// Derive issuer aliases from the filing itself. Never expand the user's document scope.
export function routeFilings(query: string, rows: Filing[]) {
  const period = /\b(20\d\d)[ _.-]+Q([1-4])\b/i;
  const filings = rows.flatMap((row) => {
    const match = period.exec(row.name);
    if (!match || !/10[ -]?Q\b/i.test(row.cover)) return [];
    const symbol = row.name.replace(match[0], '').replace(/\.pdf$/i, '').trim().toLowerCase();
    const issuer = row.cover.match(/commission\s+file\s+(?:number|no\.?)\s*[:#]?\s*[\d-]+[\s_]*(?:table columns:\s*)?([a-z][a-z0-9&.-]*)/i)?.[1]?.split('.')[0]?.toLowerCase();
    return [{ ...row, symbol, issuer, period: match[1]! + match[2]! }];
  });
  const current = query.split('\n').at(-1) ?? query;
  const matching = (q: string) => {
    const words = new Set(q.toLowerCase().match(/[a-z0-9&]+/g));
    return filings.filter((f) => words.has(f.symbol) || (f.issuer && words.has(f.issuer)));
  };
  const direct = matching(current);
  const matches = direct.length ? direct : matching(query);
  if (!matches.length) return [];
  const symbols = new Set(matches.map((f) => f.symbol));
  const candidates = filings.filter((f) => symbols.has(f.symbol)).sort((a, b) => b.period.localeCompare(a.period));
  const normalized = current.replace(/\b(first|second|third|fourth) quarter(?: of)?/gi,
    (_, ordinal: string) => 'Q' + (1 + ['first', 'second', 'third', 'fourth'].indexOf(ordinal.toLowerCase())));
  const periods = [...normalized.matchAll(/\bQ([1-4])\s*(?:of\s*)?(20\d\d)\b|\b(20\d\d)\s*Q([1-4])\b/gi)]
    .map((m) => (m[2] ?? m[3])! + (m[1] ?? m[4])!);
  const explicit = candidates.filter((f) => periods.includes(f.period));
  if (periods.length) return explicit.map((f) => f.document_id);
  const trend = /quarters|periods|over time|previous ones|evol\w*|over the reporting|over the reported|previous quarter|prior quarter|historical|over these/i.test(current);
  if (!trend && /latest|most recent|current quarter|last quarter/i.test(current)) {
    return [...symbols].map((s) => candidates.find((f) => f.symbol === s)!.document_id);
  }
  return candidates.map((f) => f.document_id);
}

const concepts: [RegExp, string[]][] = [
  [/revenue|sale/i, ['net sales', 'revenue']],
  [/operating (?:cost|expense)|operational (?:cost|spending|expense)/i, ['operating expenses','general and administrative','research and development']],
  [/R&D|research|development/i, ['research and development','technology and infrastructure']],
  [/foreign exchange|exchange rate|currency/i, ['foreign currencies','exchange rates','foreign currency']],
  [/buyback|repurchas/i, ['repurchase','treasury stock']],
  [/cash flow|liquidity/i, ['operating activities','cash flows','cash and cash equivalents']],
  [/gross (?:margin|profit)/i, ['gross margin','gross profit']],
  [/effective tax|tax rate/i, ['effective tax rate','income taxes','provision for taxes']],
  [/debt|borrowings/i, ['long-term debt','interest expense','commercial paper']],
  [/litigation|legal/i, ['legal proceedings','contingencies','litigation']],
  [/segment|breakdown|distribution|product line/i, ['segment','operating income','net sales','operating expenses']],
  [/market risk/i, ['market risk','derivative instruments']],
  [/accounting polic/i, ['accounting policies','accounting pronouncements']],
];

export function financialRelevance(query: string) {
  const terms = contentWords(query).filter((t) => t.length > 2 && !/^(?:quarter|report|recent|latest|period|change|filing|company|202\d|10-q)$/.test(t));
  const focus = terms.filter((t) => !/^(?:total|sale|revenue|financial|most|over|time|recent|reported|period|quarter|segment|various|fluctuated|acros|across|these|trend|identified|specific|different|business|company|income|change|rate|impact|generated|during)$/.test(t));
  const aliases = concepts.filter(([rule]) => rule.test(query)).flatMap(([, phrases]) => phrases);
  const pairs = terms.slice(1).map((t, i) => terms[i] + ' ' + t);
  return (text: string) => {
    const lower = text.toLowerCase().replace(/\s+/g, ' ');
    const hits = terms.filter((t) => lower.includes(t)).length;
    const phraseHits = pairs.filter((t) => lower.includes(t)).length;
    const related = aliases.filter((t) => lower.includes(t)).length;
    const numeric = /\d,\d{3}|\d\s*%/.test(text);
    const row = text.length < 480 && numeric;
    const label = lower.split(/\$|\d/)[0]!.slice(0, 75);
    const rowMatch = row && (focus.some((t) => label.includes(t)) || aliases.some((t) => label.includes(t)) || pairs.some((t) => label.includes(t)));
    // Prefer a short, explicit metric label immediately followed by amounts.
    const metricRow = row && /^.{1,70}?(?:\$\s*)?\(?[0-9,]{3,}\b/.test(lower)
      && focus.some((t) => label.split(/[^a-z0-9]+/).some((w) => w === t || w === t + 's'));
    const directLabel = row && focus.some((t) => label.trim() === t || label.trim() === t + 's');
    const fxImpact = /exchange|currency/i.test(query) && /foreign currenc/i.test(text)
      && /unfavorable|favorable|weakness|strength/i.test(text);
    return (directLabel ? 16 : 0) + (fxImpact ? 16 : 0) + (metricRow ? 14 : 0) + hits + phraseHits * 3 + related * 2 + (rowMatch ? 6 : 0)
      + (row && focus.some((t) => lower.includes(t)) ? 3 : 0)
      + (numeric && hits + related ? 1 : 0);
  };
}

// Keep relevant original lines in reading order. Preserve headings and adjacent
// rows so the model can distinguish current, comparative and cumulative columns.
export function filingExcerpt(content: string, relevance: (text: string) => number, budget: number) {
  const lines = content.split('\n').flatMap((line) => line.match(/.{1,520}(?:\s|$)|\S+/g) ?? []);
  const scores = lines.map((line) => relevance(line));
  const order = lines.map((_, i) => i).sort((a, b) => {
    const score = (i: number) => scores[i]! + 0.28 * Math.max(scores[i-1] ?? 0, scores[i+1] ?? 0)
      + (/20\d\d.*20\d\d|three months ended|nine months ended/i.test(lines[i]!) ? 7 : 0)
      + (/^(Table columns|Section):/i.test(lines[i]!) ? 1 : 0);
    return score(b) - score(a);
  });
  const keep = new Set<number>();
  for (const i of order) {
    const size = countTokens(lines[i]!) + 2;
    if (size <= budget) { keep.add(i); budget -= size; }
    if (budget < 10) break;
  }
  return lines.flatMap((line, i) => keep.has(i) ? [(i && !keep.has(i-1) ? '… ' : '') + line] : []).join('\n');
}

// Some PDFs align the first numeric row with the body instead of the date
// headings. Reverse formatRow's repeated keys only for those numeric headers.
export function financialRows(content: string) {
  let keys: string[] = [];
  return content.split('\n').map((line) => {
    if (line.startsWith('Table columns: ')) {
      const header = line.slice('Table columns: '.length).split(' | ');
      keys = header.slice(1).filter((c) => /\d,\d{3}|\d%/.test(c)).length >= 2 ? header : [];
      return keys.length ? keys.join(' ') : line;
    }
    if (!keys.length) return line;
    const fields = line.split(' | ');
    if (fields.length !== keys.length || !fields.every((field, i) => field.startsWith(keys[i] + ': '))) {
      keys = [];
      return line;
    }
    return fields.map((field, i) => {
      const value = field.slice(keys[i]!.length + 2);
      // A missing currency symbol in a percentage row isn't an extra zero.
      return keys[i] === '$' && value === '—' ? '' : value;
    }).filter(Boolean).join(' ');
  }).join('\n');
}
