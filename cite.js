// The paper's original source (DOI, arXiv, publisher page) and its BibTeX entry.
// Built from Zotero's metadata; local files only get what their filename says.

import path from 'node:path';

const ARXIV_ID = /(?:arxiv[:/ ]\s*|arxiv\.org\/(?:abs|pdf)\/)([a-z-]+(?:\.[a-z]{2})?\/\d{7}|\d{4}\.\d{4,5})(v\d+)?/i;

function cleanDoi(doi) {
  return (doi || '').trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '');
}

function arxivId(p) {
  const b = p.bib || {};
  for (const s of [b.archiveID, b.extra, b.url, p.url]) {
    const m = s && ARXIV_ID.exec(s);
    if (m) return m[1];
  }
  // Local files named after their arXiv id, e.g. "2405.17571v2.pdf"
  if (p.source === 'local') {
    const m = /(?:^|[^\d.])(\d{4}\.\d{4,5})(v\d+)?(?:[^\d]|$)/.exec(path.basename(p.file || ''));
    if (m) return m[1];
  }
  return null;
}

// Best link to the paper itself, or null.
export function sourceUrl(p) {
  const doi = cleanDoi(p.doi);
  if (doi) return `https://doi.org/${doi}`;
  const ax = arxivId(p);
  if (ax) return `https://arxiv.org/abs/${ax}`;
  const url = (p.url || '').trim();
  if (/^https?:\/\//i.test(url)) return url;
  return null;
}

// ------------------------------------------------------------ BibTeX

const TYPE = {
  journalArticle: 'article',
  magazineArticle: 'article',
  newspaperArticle: 'article',
  conferencePaper: 'inproceedings',
  book: 'book',
  bookSection: 'incollection',
  thesis: 'phdthesis',
  report: 'techreport',
};

const ascii = (s) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '');

// Escape BibTeX specials. Words with inner capitals (LLM, BlueSky, GPT-4) are
// wrapped in braces so bibliography styles don't lowercase them.
function tex(s, protectCase = false) {
  let out = String(s).replace(/\s+/g, ' ').trim()
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/([&%$#_])/g, '\\$1')
    .replace(/[{}]/g, (c) => '\\' + c)
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}');
  if (protectCase) out = out.replace(/(^|[\s(:"'-])([A-Za-z]*[a-z]*[A-Z][A-Za-z0-9]*[A-Z0-9][A-Za-z0-9]*|[A-Z][a-z]*[A-Z][A-Za-z0-9]*)(?=$|[\s),.:;?!"'-])/g, '$1{$2}');
  return out;
}

const STOP = new Set(['a', 'an', 'the', 'on', 'of', 'in', 'for', 'to', 'and', 'with', 'from', 'is', 'are', 'do', 'does', 'how', 'what', 'why', 'when', 'at', 'by']);

function citeKey(p, people, year) {
  const k = (p.bib?.citationKey || '').trim();
  if (k && /^[^\s,{}]+$/.test(k)) return k;
  const last = ascii(people[0]?.last || people[0]?.first || (p.authors || '').split(/[ ,·&]/)[0] || 'paper').toLowerCase().replace(/[^a-z]/g, '') || 'paper';
  const word = ascii(p.title || '').toLowerCase().split(/[^a-z0-9]+/).find((w) => w && !STOP.has(w)) || '';
  return last + (year || '') + word;
}

const person = (c) => (c.last && c.first ? `${c.last}, ${c.first}` : c.last || c.first);

export function bibtex(p) {
  const b = p.bib || {};
  const year = p.year || (b.date || '').match(/\d{4}/)?.[0] || (p.authors || '').match(/\b(19|20)\d{2}\b/)?.[0] || '';
  const creators = p.creators || [];
  let authors = creators.filter((c) => c.type === 'author');
  const editors = creators.filter((c) => c.type === 'editor');
  if (!authors.length && !editors.length) authors = creators;
  const isArxiv = !!arxivId(p);
  const type = TYPE[p.itemType] || 'misc';

  const fields = [];
  const add = (k, v, protect) => { if (v != null && String(v).trim()) fields.push([k, tex(v, protect)]); };

  add('title', p.title, true);
  if (authors.length) fields.push(['author', authors.map(person).map((x) => tex(x)).join(' and ')]);
  else if (p.source === 'local' && p.authors) add('author', p.authors.split('·')[0].replace(/\s+et al\.?/, ' and others').replace(/\s*&\s*/g, ' and '));
  if (editors.length && (type === 'book' || type === 'incollection' || type === 'inproceedings')) fields.push(['editor', editors.map(person).map((x) => tex(x)).join(' and ')]);
  if (type === 'article') add('journal', b.publicationTitle, true);
  if (type === 'inproceedings') add('booktitle', b.proceedingsTitle || b.conferenceName, true);
  if (type === 'incollection') add('booktitle', b.bookTitle, true);
  if (type === 'phdthesis') add('school', b.university);
  if (type === 'techreport') add('institution', b.institution || b.publisher);
  add('year', year);
  add('volume', b.volume);
  add('number', b.issue || b.number || b.reportNumber);
  if (b.pages) fields.push(['pages', tex(b.pages).replace(/\s*[-–—]+\s*/g, '--')]);
  if (type !== 'techreport') add('publisher', b.publisher || (type === 'misc' && !isArxiv ? b.repository || b.websiteTitle : ''));
  add('address', b.place);
  add('series', b.series);
  add('isbn', b.ISBN);
  add('issn', b.ISSN);
  const doi = cleanDoi(p.doi);
  if (doi) fields.push(['doi', doi]);
  if (isArxiv && (type === 'misc' || p.itemType === 'preprint')) {
    fields.push(['eprint', arxivId(p)]);
    fields.push(['archiveprefix', 'arXiv']);
    const cls = /\[([a-z-]+(?:\.[A-Z]{2})?)\]/.exec(b.extra || b.archiveID || '')?.[1];
    if (cls) fields.push(['primaryclass', cls]);
  }
  const url = sourceUrl(p);
  const link = (p.url || '').trim() || (doi ? '' : url);
  if (link && /^https?:\/\//i.test(link)) fields.push(['url', link]);

  const key = citeKey(p, authors.length ? authors : creators, year);
  const w = Math.max(...fields.map(([k]) => k.length));
  return `@${type}{${key},\n${fields.map(([k, v]) => `  ${k.padEnd(w)} = {${v}}`).join(',\n')}\n}\n`;
}
