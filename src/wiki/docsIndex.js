import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const MAX_EXCERPT_CHARS = 1200;

function tokenize(text) {
  return text
    .toLowerCase()
    .split(/[^a-z0-9äöüß]+/i)
    .filter((t) => t.length > 2);
}

/**
 * Read-only index over the published wiki docs.
 * Never writes to WIKI_DOCS_DIR — it only reads Markdown files to match
 * page paths, headings, terminology and to avoid duplicate proposals.
 */
export class DocsIndex {
  constructor(docsDir) {
    this.docsDir = docsDir;
    /** @type {Array<{ relPath: string, title: string, headings: string[], excerpt: string, keywords: Set<string> }>} */
    this.pages = [];
  }

  async scan() {
    this.pages = [];
    await this.#walk(this.docsDir, '');
    return this.pages;
  }

  async #walk(absDir, relDir) {
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return; // unreadable dir: skip silently (read-only reference)
    }
    for (const entry of entries) {
      const abs = path.join(absDir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === 'assets' || entry.name.startsWith('.')) continue;
        await this.#walk(abs, rel);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        let content = '';
        try {
          content = await readFile(abs, 'utf8');
        } catch {
          continue;
        }
        const headings = [...content.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1].trim());
        const title = headings[0] ?? path.basename(rel, '.md');
        const excerpt = content.replace(/^#{1,6}\s+.+$/gm, '').trim().slice(0, MAX_EXCERPT_CHARS);
        const keywords = new Set([
          ...tokenize(rel.replace(/\.md$/i, '').replace(/[-_/]/g, ' ')),
          ...tokenize(headings.join(' ')),
        ]);
        this.pages.push({ relPath: rel, title, headings, excerpt, keywords });
      }
    }
  }

  /**
   * Return the top-N pages most relevant to the given text, with excerpts.
   * @param {string} text
   * @param {number} [limit]
   */
  match(text, limit = 5) {
    const terms = tokenize(text);
    const scored = this.pages.map((page) => {
      let score = 0;
      for (const t of terms) {
        if (page.keywords.has(t)) score += 2;
        if (page.title.toLowerCase().includes(t)) score += 1;
        if (page.excerpt.toLowerCase().includes(t)) score += 0.5;
      }
      return { page, score };
    });
    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => ({
        relPath: s.page.relPath,
        title: s.page.title,
        headings: s.page.headings,
        excerpt: s.page.excerpt,
        score: s.score,
      }));
  }

  /** List of all known relative page paths (for target_page validation hints). */
  listPaths() {
    return this.pages.map((p) => p.relPath);
  }
}
