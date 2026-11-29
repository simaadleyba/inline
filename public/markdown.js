// Markdown + LaTeX rendering for Claude's answers.
import { marked } from '/vendor/marked.js';
import DOMPurify from '/vendor/purify.js';
import katex from '/vendor/katex/katex.mjs';

marked.setOptions({ gfm: true, breaks: false });

const MATH = [
  { re: /\$\$([\s\S]+?)\$\$/g, display: true },
  { re: /\\\[([\s\S]+?)\\\]/g, display: true },
  { re: /\\\(([\s\S]+?)\\\)/g, display: false },
  // $...$ — not currency: no space just inside the delimiters, no digit right after the closing $.
  { re: /(?<![\\$\w])\$(?!\s)([^$\n]+?)(?<!\s)\$(?![\d$])/g, display: false },
];

export function renderMarkdown(src) {
  const maths = [];
  let text = src || '';
  // Leave code spans/blocks alone.
  const code = [];
  text = text.replace(/```[\s\S]*?(```|$)|`[^`\n]+`/g, (m) => `\uE000C${code.push(m) - 1}\uE001`);
  for (const { re, display } of MATH) {
    text = text.replace(re, (_, tex) => `\uE000M${maths.push({ tex, display }) - 1}\uE001`);
  }
  text = text.replace(/\uE000C(\d+)\uE001/g, (_, i) => code[i]);
  let html = DOMPurify.sanitize(marked.parse(text));
  html = html.replace(/\uE000M(\d+)\uE001/g, (_, i) => {
    const { tex, display } = maths[i];
    try {
      return katex.renderToString(tex, { displayMode: display, throwOnError: false, output: 'html' });
    } catch {
      return display ? `$$${tex}$$` : `$${tex}$`;
    }
  });
  return html;
}
