// Looks up a cited work (from a raw reference-list entry) on Crossref, OpenAlex,
// arXiv and Semantic Scholar, and returns its metadata and abstract.


const UA = { 'User-Agent': 'Inline/0.1 (local reading tool)' };

async function getJson(url, ms = 6000) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

const words = (s) => (s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length >= 3);

// Fraction of the candidate title's words that appear in the raw reference.
function titleOverlap(title, raw) {
  const t = words(title);
  if (!t.length) return 0;
  const r = new Set(words(raw));
  return t.filter((w) => r.has(w)).length / t.length;
}

function guessTitle(raw) {
  const quoted = raw.match(/[“"]([^”"]{12,300})[”"]/);
  if (quoted) return quoted[1].replace(/[,.]\s*$/, '');
  const segs = raw.split(/(?<=[a-z0-9)\]])\.\s+(?=[A-Z0-9“"])/).map((s) => s.trim()).filter(Boolean);
  const looksLikeAuthors = (s) =>
    /\bet al\b/.test(s) || /^[A-Z][^.]{0,40},\s*[A-Z]\.?/.test(s) ||
    (s.match(/,/g) || []).length >= 2 && (s.match(/\b[A-Z]\./g) || []).length >= 1 || /\band\b.*[A-Z]\./.test(s);
  for (const s of segs.slice(0, 5)) {
    const clean = s.replace(/^\(?\d{4}[a-z]?\)?\.?\s*/, '');
    if (clean.split(/\s+/).length >= 3 && !looksLikeAuthors(clean) && !/^(in|proceedings|journal)\b/i.test(clean)) return clean;
  }
  return raw.slice(0, 200);
}

function abstractFromInverted(inv) {
  if (!inv) return '';
  const out = [];
  for (const [w, idxs] of Object.entries(inv)) for (const i of idxs) out[i] = w;
  return out.filter(Boolean).join(' ');
}

function fromOpenAlex(w, source = 'openalex') {
  return {
    source,
    title: w.display_name || w.title,
    authors: (w.authorships || []).map((a) => a.author?.display_name).filter(Boolean),
    year: w.publication_year,
    venue: w.primary_location?.source?.display_name || '',
    abstract: abstractFromInverted(w.abstract_inverted_index),
    doi: w.doi ? w.doi.replace('https://doi.org/', '') : null,
    url: w.doi || w.id,
    oaUrl: w.open_access?.oa_url || null,
    citedBy: w.cited_by_count ?? null,
  };
}

async function lookupArxiv(id) {
  let xml = '';
  try {
    const r = await fetch(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`, { headers: UA, signal: AbortSignal.timeout(6000) });
    xml = await r.text();
  } catch {}
  const entry = xml.split('<entry>')[1];
  if (!entry) return arxivFromPage(id); // API busy ("Rate exceeded") or down
  const tag = (t) => (entry.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)) || [])[1]?.replace(/\s+/g, ' ').trim() || '';
  return {
    source: 'arxiv',
    title: tag('title'),
    authors: [...entry.matchAll(/<name>([^<]+)<\/name>/g)].map((m) => m[1]),
    year: Number(tag('published').slice(0, 4)) || null,
    venue: 'arXiv',
    abstract: tag('summary'),
    doi: null,
    url: `https://arxiv.org/abs/${id}`,
    oaUrl: `https://arxiv.org/pdf/${id}`,
    citedBy: null,
  };
}

// The arXiv abstract page has the paper's metadata in <meta name="citation_*"> tags.
async function arxivFromPage(id) {
  try {
    const r = await fetch(`https://arxiv.org/abs/${encodeURIComponent(id)}`, { headers: UA, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const page = await r.text();
    const dec = (t) => t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/\s+/g, ' ').trim();
    const meta = (name) => [...page.matchAll(new RegExp(`<meta name="${name}" content="([^"]*)"`, 'g'))].map((m) => dec(m[1]));
    const title = meta('citation_title')[0];
    if (!title) return null;
    return {
      source: 'arxiv',
      title,
      authors: meta('citation_author').map((a) => a.split(',').reverse().join(' ').trim()),
      year: Number((meta('citation_date')[0] || '').slice(0, 4)) || null,
      venue: 'arXiv',
      abstract: meta('citation_abstract')[0] || '',
      doi: null,
      url: `https://arxiv.org/abs/${id}`,
      oaUrl: `https://arxiv.org/pdf/${id}`,
      citedBy: null,
    };
  } catch { return null; }
}

// Europe PMC returns abstracts for anything indexed in PubMed/PMC (most Nature,
// Science, PNAS, PLOS papers), even when the publisher hides them elsewhere.
async function europePmcAbstract(doi) {
  try {
    const q = encodeURIComponent(`DOI:"${doi}"`);
    const r = await getJson(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${q}&resultType=core&format=json&pageSize=1`, 8000);
    return (r?.resultList?.result?.[0]?.abstractText || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  } catch { return ''; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ARXIV_ID = /arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})|10\.48550\/arxiv\.(\d{4}\.\d{4,5})/i;

// Semantic Scholar turns away bursts of key-less requests (429): retry briefly.
async function semanticScholar(id) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`https://api.semanticscholar.org/graph/v1/paper/${id}?fields=abstract,tldr,openAccessPdf,externalIds`, { headers: UA, signal: AbortSignal.timeout(6000) });
      if (r.status === 429) { await sleep(1200 * (i + 1)); continue; }
      return r.ok ? await r.json() : null;
    } catch { return null; }
  }
  return null;
}

// Many publishers (e.g. Springer Nature, Elsevier) don't share abstracts with
// Crossref/OpenAlex, so try, in order: OpenAlex, Europe PMC, the arXiv version,
// then Semantic Scholar.
async function enrichAbstract(meta) {
  if (meta.abstract) return meta;
  if (meta.doi) {
    try {
      const oa = fromOpenAlex(await getJson(`https://api.openalex.org/works/doi:${encodeURIComponent(meta.doi)}`));
      meta.abstract = oa.abstract;
      meta.oaUrl ||= oa.oaUrl;
      meta.citedBy ??= oa.citedBy;
    } catch {}
  }
  if (!meta.abstract && meta.doi) meta.abstract = await europePmcAbstract(meta.doi);
  const fromArxiv = async (id) => {
    const a = await lookupArxiv(id).catch(() => null);
    if (a?.abstract) { meta.abstract = a.abstract; meta.oaUrl ||= a.oaUrl; }
  };
  const ax = [meta.oaUrl, meta.url, meta.doi].filter(Boolean).join(' ').match(ARXIV_ID);
  if (!meta.abstract && ax) await fromArxiv(ax[1] || ax[2]);
  if (!meta.abstract && meta.doi) {
    const s2 = await semanticScholar(`DOI:${encodeURIComponent(meta.doi)}`);
    if (s2) {
      meta.abstract = s2.abstract || '';
      meta.oaUrl ||= s2.openAccessPdf?.url || null;
      if (!meta.abstract && s2.externalIds?.ArXiv) await fromArxiv(s2.externalIds.ArXiv);
      if (!meta.abstract && s2.tldr?.text) meta.abstract = `(one-sentence summary) ${s2.tldr.text}`;
    }
  }
  return meta;
}

const lookupCache = new Map();

export async function lookupReference(raw) {
  const ref = raw.replace(/^\s*\[\d+\]\s*|^\s*\d{1,3}\.\s+/, '').replace(/\s+/g, ' ').trim().slice(0, 600);
  if (!ref) return null;
  if (lookupCache.has(ref)) return lookupCache.get(ref);
  let found = null;
  try {
    const arxiv = ref.match(/arXiv[:\s]*(\d{4}\.\d{4,5})|arxiv\.org\/abs\/(\d{4}\.\d{4,5})/i);
    const doi = ref.match(/\b(10\.\d{4,9}\/[^\s,;]+[^\s,;.])/);
    if (doi) {
      try {
        found = fromOpenAlex(await getJson(`https://api.openalex.org/works/doi:${encodeURIComponent(doi[1])}`));
      } catch {}
    }
    if (!found && arxiv) found = await lookupArxiv(arxiv[1] || arxiv[2]).catch(() => null);
    if (!found) {
      const cr = await getJson(`https://api.crossref.org/works?rows=3&select=DOI,title,author,issued,container-title,abstract&query.bibliographic=${encodeURIComponent(ref)}`).catch(() => null);
      const best = (cr?.message?.items || [])
        .map((it) => ({ it, score: titleOverlap(it.title?.[0], ref) }))
        .sort((a, b) => b.score - a.score)[0];
      if (best && best.score >= 0.75) {
        const it = best.it;
        found = {
          source: 'crossref',
          title: it.title?.[0],
          authors: (it.author || []).map((a) => [a.given, a.family].filter(Boolean).join(' ')),
          year: it.issued?.['date-parts']?.[0]?.[0] || null,
          venue: it['container-title']?.[0] || '',
          abstract: (it.abstract || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
          doi: it.DOI,
          url: `https://doi.org/${it.DOI}`,
          oaUrl: null,
          citedBy: null,
        };
      }
    }
    if (!found) {
      const q = guessTitle(ref);
      const oa = await getJson(`https://api.openalex.org/works?per-page=5&search=${encodeURIComponent(q)}`).catch(() => null);
      const best = (oa?.results || [])
        .map((w) => ({ w, score: titleOverlap(w.display_name, ref) }))
        .sort((a, b) => b.score - a.score)[0];
      if (best && best.score >= 0.75) found = fromOpenAlex(best.w);
    }
    if (found) found = await enrichAbstract(found);
  } catch (e) {
    console.warn('lookup failed:', e.message);
  }
  lookupCache.set(ref, found);
  return found;
}

