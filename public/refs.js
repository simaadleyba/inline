// Extracts a paper's reference list from PDF.js text content and matches
// in-text citations ("[12]", "[3, 5–7]", "Hardt et al., 2016", "Dwork and Roth (2014)")
// to entries in it.

const HEADING = /^\s*(?:[\dIVX]+\.?\s*)?(references|bibliography|works cited|literature cited|references and notes|cited literature)\s*$/i;
// Appendix headings: "Appendix", "A Proofs", "B.1 Additional results".
const END = /^\s*(?:(?:Appendix|Appendices|APPENDIX|Supplementary|Supplemental)\b|[A-H](?:\.\d+)?\.?\s+[A-Z][a-z]+(?:\s+[A-Za-z][\w-]*){0,6}$)/;

// Back-matter sections that often follow the reference list.
const TAIL = /^\s*(?:Acknowledg(?:e)?ments?|Author contributions|Competing interests|Data availability|Code availability|Additional information|Funding|Declaration of competing interest|CRediT authorship|(?:[A-Z][\w-]*\s+)?(?:Paper\s+)?Checklist|Ethics Statement|Ethical (?:Statement|Considerations)|Broader Impacts?(?: Statement)?)\b/;

// Turn PDF.js text items into lines, keeping reading order and x position.
// `vp` is the page's viewport at scale 1 (a number = page width, for older callers).
export function linesFromTextContent(tc, pageNum, vp) {
  const W = typeof vp === 'number' ? vp : vp.width;
  const H = typeof vp === 'number' ? 0 : vp.height;
  const lines = [];
  let cur = null;
  const finish = () => {
    cur.text = cur.text.replace(/\s+/g, ' ').trim();
    if (cur.text) lines.push(cur);
    cur = null;
  };
  for (const it of tc.items) {
    if (!('str' in it)) continue;
    let vx = it.transform[4], vy = it.transform[5];
    if (H) [vx, vy] = vp.convertToViewportPoint(it.transform[4], it.transform[5]);
    const size = Math.hypot(it.transform[2], it.transform[3]) || it.height || 0;
    if (!cur) cur = { text: '', x: it.transform[4], page: pageNum, col: it.transform[4] > W * 0.48 ? 1 : 0, gx0: Infinity, gx1: -Infinity, gy0: Infinity, gy1: -Infinity };
    cur.text += it.str;
    if (H && it.str.trim()) {
      cur.gx0 = Math.min(cur.gx0, vx / W);
      cur.gx1 = Math.max(cur.gx1, (vx + (it.width || 0)) / W);
      cur.gy0 = Math.min(cur.gy0, (vy - size * 0.85) / H);
      cur.gy1 = Math.max(cur.gy1, (vy + size * 0.2) / H);
    }
    if (it.hasEOL) finish();
  }
  if (cur && cur.text.trim()) finish();
  return lines;
}

// Where a line sits on its page, as a rect in page fractions (for flashing it).
export const lineRect = (l) => (Number.isFinite(l.gx0) ? { page: l.page, x: l.gx0, y: l.gy0, w: l.gx1 - l.gx0, h: l.gy1 - l.gy0 } : null);

function joinLines(a, b) {
  // de-hyphenate words broken across lines
  if (/[a-z]-$/.test(a) && /^[a-z]/.test(b)) return a.slice(0, -1) + b;
  return a + ' ' + b;
}

export function extractReferences(allLines) {
  let start = -1;
  for (let i = allLines.length - 1; i >= 0; i--) {
    if (HEADING.test(allLines[i].text)) { start = i; break; }
  }
  if (start < 0) return { entries: [], section: '', style: 'none' };

  // Running headers/footers ("Bono et al.: Preprint … Page 25 of 25") repeat across pages.
  const norm = (t) => t.replace(/\d+/g, '#').toLowerCase();
  const pagesFor = new Map();
  for (const l of allLines) {
    const k = norm(l.text);
    if (!pagesFor.has(k)) pagesFor.set(k, new Set());
    pagesFor.get(k).add(l.page);
  }
  // Only lines at the very top or bottom of a page count as headers/footers.
  const edge = new Set();
  allLines.forEach((l, i) => {
    const prev = allLines[i - 1], next = allLines[i + 1];
    const first2 = !prev || prev.page !== l.page || !allLines[i - 2] || allLines[i - 2].page !== l.page;
    const last2 = !next || next.page !== l.page || !allLines[i + 2] || allLines[i + 2].page !== l.page;
    if (first2 || last2) edge.add(l);
  });
  const running = (l) => edge.has(l) && l.text.length < 120 && pagesFor.get(norm(l.text)).size >= 3;

  const lines = [];
  for (let i = start + 1; i < allLines.length; i++) {
    const l = allLines[i];
    if (TAIL.test(l.text)) break;
    if (running(l)) continue;
    // Stop at an appendix heading: short line like "A Proofs" or "Appendix".
    if (lines.length > 5 && l.text.length < 60 && !/\d{4}/.test(l.text) && !/,/.test(l.text) && END.test(l.text)) {
      // Only stop if what follows no longer looks like references.
      const ahead = allLines.slice(i + 1, i + 4).map((x) => x.text);
      if (!ahead.some((t) => /^\[\d+\]|^\d{1,3}\.\s/.test(t) || /\b(1[89]|20)\d{2}\b/.test(t))) break;
    }
    if (/^\d{1,3}$/.test(l.text)) continue; // page numbers
    lines.push(l);
  }
  const section = lines.map((l) => l.text).join('\n');

  const bracket = lines.filter((l) => /^\[\d{1,3}\]/.test(l.text)).length;
  // "1. Name, A. ... 2019." — numbered entries must count up from 1 and look like references.
  const dottedLines = lines.filter((l) => /^\d{1,3}\.\s+\S/.test(l.text));
  const nums = dottedLines.map((l) => Number(l.text.match(/^\d+/)[0]));
  const sequential = nums.length >= 5 && nums[0] <= 2 && nums.filter((v, i) => i === 0 || v === nums[i - 1] + 1).length >= nums.length * 0.8;
  // A year somewhere in the entry (it's often at the end, on a later line).
  const yearNear = (l) => {
    const i = lines.indexOf(l);
    return lines.slice(i, i + 4).some((x) => /\b(1[89]|20)\d{2}\b/.test(x.text));
  };
  const withYears = dottedLines.filter(yearNear).length >= dottedLines.length * 0.5;
  const dotted = sequential && withYears ? dottedLines.length : 0;
  let style, isStart;
  if (bracket >= 3) {
    style = 'numbered';
    isStart = (l) => /^\[\d{1,3}\]/.test(l.text);
  } else if (dotted >= 5) {
    style = 'numbered';
    isStart = (l) => /^\d{1,3}\.\s+\S/.test(l.text);
  } else {
    style = 'author-year';
    // Hanging indent: entry starts sit at the column's left edge, continuations are indented.
    const minX = {};
    for (const l of lines) {
      const k = l.page + ':' + l.col;
      minX[k] = Math.min(minX[k] ?? Infinity, l.x);
    }
    const atEdge = (l) => l.x - minX[l.page + ':' + l.col] < 2;
    const frac = lines.filter(atEdge).length / Math.max(1, lines.length);
    const hanging = frac > 0.12 && frac < 0.75;
    isStart = (l, prev) => {
      if (!prev) return true;
      if (hanging) return atEdge(l);
      return /[.)\]]$/.test(prev.text) && /^[A-Z\p{Lu}][\p{L}'’\-]+,?\s+(?:[A-Z]\.|[A-Z][a-z]+|and\b|&)/u.test(l.text);
    };
  }

  const entries = [];
  let prev = null;
  for (const l of lines) {
    if (isStart(l, prev) || !entries.length) entries.push({ text: l.text, page: l.page, lines: [l] });
    else {
      const e = entries[entries.length - 1];
      e.text = joinLines(e.text, l.text);
      e.lines.push(l);
    }
    prev = l;
  }
  for (const [i, e] of entries.entries()) {
    const num = e.text.match(/^\[(\d{1,3})\]|^(\d{1,3})\.\s/);
    e.num = num ? Number(num[1] || num[2]) : style === 'numbered' ? i + 1 : null;
    e.year = (e.text.match(/\b(1[89]\d{2}|20\d{2})[a-z]?\b/) || [])[0] || null;
    e.head = e.text.replace(/^\[\d+\]\s*|^\d+\.\s+/, '').slice(0, 120);
  }
  return { entries: entries.filter((e) => e.text.length > 15), section, style };
}

function expandNumbers(s) {
  const out = new Set();
  for (const part of s.split(/[,;]/)) {
    const r = part.match(/(\d{1,3})\s*[–—\-]\s*(\d{1,3})/);
    if (r) {
      const [a, b] = [Number(r[1]), Number(r[2])];
      if (b >= a && b - a < 40) for (let i = a; i <= b; i++) out.add(i);
    } else {
      const n = part.match(/\d{1,3}/);
      if (n) out.add(Number(n[0]));
    }
  }
  return [...out];
}

const STOP = new Set(['et', 'al', 'and', 'see', 'e.g', 'eg', 'i.e', 'cf', 'in', 'the', 'also', 'for', 'as', 'by', 'of', 'with', 'from', 'following', 'work', 'prior']);

export function matchCitation(selection, refs) {
  const m = matchEntries(selection, refs);
  return { entries: m.entries.map((e) => e.text), selectionIsEntry: m.selectionIsEntry };
}

export function matchEntries(selection, refs) {
  const sel = selection.replace(/\s+/g, ' ').trim();
  const { entries, style } = refs;
  if (!entries.length) return { entries: [], selectionIsEntry: looksLikeEntry(sel) };

  // Selection is itself a bibliography entry (selected at the bottom of the paper).
  if (looksLikeEntry(sel)) return { entries: [], selectionIsEntry: true };

  // Numbered citations: "[12]", "[3, 5-7]", "12", superscripts.
  const numeric = sel.match(/^\[?\(?\s*\d{1,3}(?:\s*[,;–—\-]\s*\d{1,3})*\s*\)?\]?$/) || (style === 'numbered' && /\[\d/.test(sel));
  if (numeric) {
    const joined = sel.replace(/\]\s*[–—\-]\s*\[/g, '–'); // "[3]–[5]" → "[3–5]"
    const brackets = [...joined.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]).join(',') || sel;
    const nums = expandNumbers(brackets);
    const found = nums.map((n) => entries.find((e) => e.num === n)).filter(Boolean);
    if (found.length) return { entries: found, selectionIsEntry: false };
  }

  // Author–year citations, possibly several: "(Dwork et al., 2012; Hardt et al., 2016)"
  const chunks = sel.split(/;/);
  const out = [];
  for (const c of chunks) {
    const years = [...c.matchAll(/\b(1[89]\d{2}|20\d{2})([a-z])?\b/g)];
    if (!years.length) continue;
    const names = [...c.matchAll(/\b([A-Z\p{Lu}][\p{L}'’\-]{1,})/gu)].map((m) => m[1]).filter((n) => !STOP.has(n.toLowerCase()));
    for (const y of years) {
      let best = null, bestScore = 0;
      for (const e of entries) {
        if (!e.year || !e.year.startsWith(y[1])) continue;
        if (y[2] && e.year !== y[1] + y[2] && !e.text.includes(y[1] + y[2])) continue;
        const head = e.text.slice(0, 160).toLowerCase();
        let score = 1;
        for (const n of names) if (head.includes(n.toLowerCase())) score += 3;
        if (names[0] && head.replace(/^\[\d+\]\s*/, '').startsWith(names[0].toLowerCase())) score += 2;
        if (score > bestScore) { best = e; bestScore = score; }
      }
      if (best && bestScore >= 4 && !out.includes(best)) out.push(best);
    }
  }
  return { entries: out, selectionIsEntry: false };
}

function looksLikeEntry(s) {
  return s.length > 60 && /\b(1[89]\d{2}|20\d{2})\b/.test(s) && (s.match(/[.,]/g) || []).length >= 3;
}
