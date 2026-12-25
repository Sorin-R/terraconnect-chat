const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", pound: "£", euro: "€", copy: "©", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      // 0 can't be stored, surrogates and numbers past the end of Unicode aren't characters.
      const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
      return valid ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/*
 * The helpers below look for tags with indexOf instead of one big regular expression. A page with thousands of
 * tags that never close would keep such an expression busy for hours, and the whole server with it.
 */

const asciiLower = (s: string) => s.replace(/[A-Z]+/g, (c) => c.toLowerCase());

/** What is between the first <tag ...> and the next </tag>, or null. */
function inside(html: string, lower: string, tag: string): string | null {
  const open = new RegExp(`<${tag}(?=[\\s>])`).exec(lower);
  if (!open) return null;
  const start = lower.indexOf(">", open.index);
  const end = start < 0 ? -1 : lower.indexOf(`</${tag}`, start);
  return end < 0 ? null : html.slice(start + 1, end);
}

/** Cuts out comments and elements that aren't content, such as scripts and menus. One that never closes is left in. */
function dropNonContent(html: string): string {
  const lower = asciiLower(html);
  const open = /<(?:!--|(script|style|noscript|svg|nav|header|footer|form|iframe|template)\b)/g;
  const neverCloses = new Set<string>();
  let out = "";
  let from = 0;
  for (let m = open.exec(lower); m; m = open.exec(lower)) {
    const close = m[1] ? `</${m[1]}` : "-->";
    if (neverCloses.has(close)) continue;
    const at = lower.indexOf(close, m.index);
    const end = at < 0 ? -1 : lower.indexOf(">", at);
    if (end < 0) {
      neverCloses.add(close);
      continue;
    }
    out += `${html.slice(from, m.index)} `;
    from = open.lastIndex = end + 1;
  }
  return out + html.slice(from);
}

/** Turns the remaining tags into line breaks or spaces. */
function dropTags(html: string): string {
  // After the last ">" there can't be a tag, only text.
  const end = html.lastIndexOf(">") + 1;
  const tagged = html
    .slice(0, end)
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|li|h[1-6]|tr|ul|ol|table|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<h[1-6][^>]*>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ");
  return tagged + html.slice(end);
}

/** Readable text from an HTML page: drops scripts, styles, navigation, header and footer. */
export function htmlToText(html: string): { title: string; text: string } {
  const lower = asciiLower(html);
  const title = decodeEntities((inside(html, lower, "title") ?? "").replace(/\s+/g, " ").trim());
  const body = inside(html, lower, "main") ?? inside(html, lower, "body") ?? html;
  const text = decodeEntities(dropTags(dropNonContent(body)))
    .split("\n")
    .map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim())
    .filter((l, i, arr) => l || (arr[i - 1] ?? "") !== "")
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

export function sitemapUrls(xml: string, limit = 200): string[] {
  const urls = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decodeEntities(m[1]!));
  return [...new Set(urls)].slice(0, limit);
}

/** Splits text into overlapping chunks of about maxChars, breaking on paragraphs, then sentences. */
export function chunkText(text: string, maxChars = 1800, overlap = 200): string[] {
  const clean = text.replace(/\r/g, "").trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const pieces: string[] = [];
  for (const para of clean.split(/\n{2,}/)) {
    if (para.length <= maxChars) pieces.push(para);
    else {
      let cur = "";
      for (const sentence of para.split(/(?<=[.!?])\s+/)) {
        if ((cur + " " + sentence).length > maxChars && cur) {
          pieces.push(cur);
          cur = sentence;
        } else cur = cur ? `${cur} ${sentence}` : sentence;
        while (cur.length > maxChars) {
          pieces.push(cur.slice(0, maxChars));
          cur = cur.slice(maxChars);
        }
      }
      if (cur) pieces.push(cur);
    }
  }
  const chunks: string[] = [];
  let cur = "";
  for (const p of pieces) {
    if (cur && cur.length + p.length + 2 > maxChars) {
      chunks.push(cur);
      const tail = cur.slice(-overlap);
      cur = `${tail.slice(tail.indexOf(" ") + 1)}\n\n${p}`;
    } else cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) chunks.push(cur);
  return chunks;
}
