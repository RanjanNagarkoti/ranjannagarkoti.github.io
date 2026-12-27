#!/usr/bin/env node
/**
 * generate-sitemap.js  (no dependencies, Node 16+)
 *
 * Builds sitemap.xml from the real .html files in your repo instead of a hand-typed list.
 *
 *   node generate-sitemap.js            write sitemap.xml, make sure robots.txt points to it, print an SEO report
 *   node generate-sitemap.js --check    report only, write nothing, exit 1 if there are errors (good for CI)
 *   node generate-sitemap.js --fix      also rewrite canonical / og:url / JSON-LD URLs that do not match the file's real path
 *   node generate-sitemap.js --no-lastmod   leave <lastmod> out entirely
 *
 * What it does and why:
 *  - <loc> comes from each page's own <link rel="canonical">, so the sitemap and the pages can never disagree.
 *  - <lastmod> is the date of the last git commit that touched the file (falls back to the file's modified time).
 *    Google only trusts lastmod when it is accurate, so it is NOT set to "today" for every page.
 *  - <changefreq> and <priority> are left out. Google ignores both.
 *  - Pages with <meta name="robots" content="noindex"> are skipped.
 *  - It warns about missing or wrong canonicals, broken internal links, duplicate URLs, weak titles and
 *    descriptions, missing og:image, and invalid JSON-LD.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ----------------------------------------------------------------------------
// Settings
// ----------------------------------------------------------------------------
const SITE_URL = 'https://www.ranjannagarkoti.com.np';   // no trailing slash; must match your preferred (www or non-www) host
const ROOT = process.cwd();
const OUTPUT = path.join(ROOT, 'sitemap.xml');
const ROBOTS = path.join(ROOT, 'robots.txt');

const SKIP_DIRS = new Set(['node_modules', '.git', '.github', '.vscode', 'assets', 'images', 'img', 'css', 'js']);
const SKIP_FILES = [/^404\.html$/i, /^google[0-9a-f]+\.html$/i, /^BingSiteAuth/i, /\.min\.html$/i];

const args = new Set(process.argv.slice(2));
const CHECK_ONLY = args.has('--check');
const FIX = args.has('--fix');
const NO_LASTMOD = args.has('--no-lastmod');

// ----------------------------------------------------------------------------
// Small helpers
// ----------------------------------------------------------------------------
const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
    } else if (/\.html?$/i.test(entry.name) && !SKIP_FILES.some((re) => re.test(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

/** The URL a file is served at, e.g. index.html -> /, simulations/a.html -> /simulations/a.html */
function expectedUrl(file) {
  const r = rel(file);
  if (r === 'index.html') return `${SITE_URL}/`;
  if (r.endsWith('/index.html')) return `${SITE_URL}/${r.slice(0, -'index.html'.length)}`;
  return `${SITE_URL}/${r}`;
}

function gitDate(file) {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%cI', '--', file], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    if (out) return { date: out.slice(0, 10), source: 'git' };
  } catch (e) { /* not a git repo, or git missing */ }
  return { date: fs.statSync(file).mtime.toISOString().slice(0, 10), source: 'file time' };
}

function stripTags(s) {
  return s.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Pull what we need out of the HTML with simple patterns (good enough for hand-written pages). */
function inspect(file) {
  const html = fs.readFileSync(file, 'utf8');
  const attr = (tag, name) => {
    const m = tag.match(new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
    return m ? (m[2] !== undefined ? m[2] : m[3]) : null;
  };
  const metas = [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => m[0]);
  const metaBy = (key, val) => {
    const tag = metas.find((t) => (attr(t, key) || '').toLowerCase() === val);
    return tag ? attr(tag, 'content') : null;
  };
  const linkTags = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const canonTag = linkTags.find((t) => (attr(t, 'rel') || '').toLowerCase() === 'canonical');
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [, null])[1];
  const h1s = (html.match(/<h1\b/gi) || []).length;
  const ld = [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const hrefs = [...html.matchAll(/<a\b[^>]*\bhref\s*=\s*("([^"]*)"|'([^']*)')/gi)].map((m) => m[2] !== undefined ? m[2] : m[3]);
  const bodyText = stripTags((html.match(/<body[\s\S]*<\/body>/i) || [''])[0]);
  return {
    html,
    canonical: canonTag ? attr(canonTag, 'href') : null,
    robots: (metaBy('name', 'robots') || '').toLowerCase(),
    title: title ? title.replace(/\s+/g, ' ').trim() : null,
    description: metaBy('name', 'description'),
    ogTitle: metaBy('property', 'og:title'),
    ogImage: metaBy('property', 'og:image'),
    ogUrl: metaBy('property', 'og:url'),
    h1s,
    ld,
    hrefs,
    words: bodyText ? bodyText.split(' ').length : 0,
    lang: (html.match(/<html[^>]*\blang\s*=\s*["']([^"']+)/i) || [, null])[1]
  };
}

// ----------------------------------------------------------------------------
// Scan
// ----------------------------------------------------------------------------
const files = walk(ROOT).sort((a, b) => {
  // homepage first, then alphabetical
  if (rel(a) === 'index.html') return -1;
  if (rel(b) === 'index.html') return 1;
  return rel(a).localeCompare(rel(b));
});

const errors = [];
const warnings = [];
const notes = [];
const pages = [];
const seen = new Map();

for (const file of files) {
  const name = rel(file);
  const info = inspect(file);
  const expect = expectedUrl(file);

  if (/noindex/.test(info.robots)) { notes.push(`${name}: skipped (robots noindex)`); continue; }

  // --- canonical must exist and match where the file really lives
  let loc = info.canonical;
  if (!loc) {
    errors.push(`${name}: no <link rel="canonical">. Using ${expect} for the sitemap, but add the tag.`);
    loc = expect;
  } else if (loc !== expect) {
    const msg = `${name}: canonical is ${loc} but the file is served at ${expect}.`;
    if (FIX) {
      notes.push(`${name}: ${msg} Fixed.`);
      if (!CHECK_ONLY) {
        let html = info.html.split(loc).join(expect);   // canonical, og:url, twitter:url, JSON-LD urls
        fs.writeFileSync(file, html);
        info.html = html;
      }
      loc = expect;
    } else {
      errors.push(`${msg} Run with --fix to correct it. Google may ignore your sitemap URL and pick its own canonical.`);
      loc = expect;   // sitemap always uses the real path so it is at least correct
    }
  }
  if (!loc.startsWith(SITE_URL)) errors.push(`${name}: canonical host differs from SITE_URL (${SITE_URL}). Pick one of www or non-www and keep it everywhere.`);

  // --- duplicates
  if (seen.has(loc)) errors.push(`${name}: same URL as ${seen.get(loc)} (${loc}).`);
  seen.set(loc, name);

  // --- on-page basics that affect ranking
  if (!info.title) errors.push(`${name}: missing <title>.`);
  else if (info.title.length < 25 || info.title.length > 65) warnings.push(`${name}: title is ${info.title.length} characters. Aim for roughly 30 to 60 so Google does not cut or rewrite it.`);
  if (!info.description) errors.push(`${name}: missing meta description.`);
  else if (info.description.length < 70 || info.description.length > 165) warnings.push(`${name}: meta description is ${info.description.length} characters. Aim for roughly 80 to 160.`);
  if (info.h1s !== 1) warnings.push(`${name}: has ${info.h1s} <h1> tags. Use exactly one.`);
  if (!info.ogImage) warnings.push(`${name}: no og:image. Links shared on LinkedIn, WhatsApp and X will have no preview card.`);
  if (!info.lang) warnings.push(`${name}: <html> has no lang attribute.`);
  if (info.words < 150) warnings.push(`${name}: only about ${info.words} words of visible text. Thin pages rank poorly. Add a short explanation, a how-it-works section or FAQs.`);
  info.ld.forEach((block, i) => { try { JSON.parse(block); } catch (e) { errors.push(`${name}: JSON-LD block ${i + 1} is not valid JSON (${e.message}).`); } });

  // --- broken internal links
  info.hrefs.forEach((href) => {
    if (!href || /^(https?:|mailto:|tel:|#|javascript:|data:)/i.test(href)) return;
    const clean = href.split('#')[0].split('?')[0];
    if (!clean) return;
    const target = clean.startsWith('/') ? path.join(ROOT, clean) : path.resolve(path.dirname(file), clean);
    const candidates = [target, target + '.html', path.join(target, 'index.html')];
    if (!candidates.some((c) => fs.existsSync(c) && fs.statSync(c).isFile())) {
      errors.push(`${name}: broken internal link "${href}".`);
    }
  });

  const lm = NO_LASTMOD ? null : gitDate(file);
  pages.push({ name, loc, lastmod: lm ? lm.date : null, lmSource: lm ? lm.source : null });
}

// ----------------------------------------------------------------------------
// Write sitemap.xml
// ----------------------------------------------------------------------------
const xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
  .concat(pages.map((p) => `  <url>\n    <loc>${xmlEscape(p.loc)}</loc>${p.lastmod ? `\n    <lastmod>${p.lastmod}</lastmod>` : ''}\n  </url>`))
  .concat(['</urlset>', '']).join('\n');

if (!CHECK_ONLY) {
  fs.writeFileSync(OUTPUT, xml);

  // make sure robots.txt exists and advertises the sitemap, without touching existing rules
  const line = `Sitemap: ${SITE_URL}/sitemap.xml`;
  if (!fs.existsSync(ROBOTS)) {
    fs.writeFileSync(ROBOTS, `User-agent: *\nAllow: /\n\n${line}\n`);
    notes.push('robots.txt did not exist, created it.');
  } else {
    const cur = fs.readFileSync(ROBOTS, 'utf8');
    if (!/^\s*Sitemap:/im.test(cur)) {
      fs.writeFileSync(ROBOTS, cur.replace(/\s*$/, '\n') + `\n${line}\n`);
      notes.push('Added the Sitemap line to robots.txt.');
    }
  }
}

// ----------------------------------------------------------------------------
// Report
// ----------------------------------------------------------------------------
console.log(`\n${CHECK_ONLY ? 'Checked' : 'Wrote'} ${pages.length} URL${pages.length === 1 ? '' : 's'}${CHECK_ONLY ? '' : ' to sitemap.xml'}\n`);
pages.forEach((p) => console.log(`  ${p.lastmod || '          '}  ${p.loc}${p.lmSource === 'file time' ? '   (date from file time, commit the file for an accurate date)' : ''}`));
if (notes.length) { console.log('\nNotes'); notes.forEach((n) => console.log('  - ' + n)); }
if (warnings.length) { console.log('\nWarnings (worth fixing for ranking)'); warnings.forEach((w) => console.log('  - ' + w)); }
if (errors.length) { console.log('\nErrors (fix these first)'); errors.forEach((e) => console.log('  - ' + e)); }
console.log(`\n${errors.length} error${errors.length === 1 ? '' : 's'}, ${warnings.length} warning${warnings.length === 1 ? '' : 's'}.`);
console.log('Next: submit https://' + SITE_URL.replace(/^https?:\/\//, '') + '/sitemap.xml in Google Search Console > Sitemaps.\n');
if (CHECK_ONLY && errors.length) process.exit(1);