/**
 * Runs in the PUBLIC mirror repo (workflow mirror/pull.yml). Downloads the static mirror that the site publishes at
 * https://moneywithai.net/mirror/ and puts it in ./site. No credential: the package is public, and the workflow commits
 * with GitHub's own per-run token. Built by scripts/resilience/mirror-package.mjs in the private repo.
 *
 * Prints changed=true|false (also to $GITHUB_OUTPUT). Unchanged site: nothing is downloaded, except that the
 * download counts are refreshed once a day. Any doubt about the package: exit 1 and ./site stays as it is.
 * Usage: node pull-mirror.mjs [--origin https://moneywithai.net] [--site site]
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const ORIGIN = opt('origin', 'https://moneywithai.net').replace(/\/$/, '');
const SITE = resolve(opt('site', 'site'));
const STAMP = join(SITE, 'mirror-source.json');
const MAX = 25 * 1024 * 1024;
const DAY = 20 * 3600 * 1000;
const SECRET = /IP_PEPPER=|AE_READ_TOKEN=|sk_live_|rk_live_|ghp_[A-Za-z0-9]{20}|github_pat_|-----BEGIN [A-Z ]*PRIVATE KEY|CF_KV_|BACKUP_PASSPHRASE|"(sub|lead|sponsor|admin):[a-z]/;

const get = async (path) => {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(ORIGIN + path, { headers: { 'User-Agent': 'moneywithai-resilience/1 (mirror)' }, redirect: 'error', signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) { last = e; if (i < 2) await new Promise((ok) => setTimeout(ok, 5000)); }
  }
  throw last;
};
const walk = (d) => readdirSync(d).flatMap((n) => {
  const p = join(d, n); const s = lstatSync(p);
  if (s.isDirectory()) return walk(p);
  if (!s.isFile()) throw new Error('not a regular file: ' + n);
  return [p];
});
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const done = (changed, commit = '') => {
  console.log(`changed=${changed}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\ncommit=${short()}\n`);
};

const manifest = async () => {
  const j = JSON.parse((await get('/mirror/manifest.json')).toString('utf8'));
  if (!/^[0-9a-f]{64}$/.test(j.sha256 || '') || !/^[0-9a-f]{64}$/.test(j.tree_sha256 || '') || !(j.size > 0 && j.size <= MAX)) throw new Error('bad manifest');
  return j;
};
let m = await manifest();
const short = () => (/^[0-9a-f]{40}$/.test(m.commit || '') ? m.commit.slice(0, 7) : 'unknown');
const prev = readJson(STAMP);
const siteChanged = !prev || prev.commit !== m.commit || !existsSync(join(SITE, 'index.html'));
const countsDue = !prev || !(Date.now() - Date.parse(prev.pulled_at) < DAY);
if (!siteChanged && !countsDue) { done(false); process.exit(0); }

const tmp = mkdtempSync(join(tmpdir(), 'pull-'));
try {
  const tar = join(tmp, 'site.tar.gz');
  // A deploy between the two downloads gives a package from another build: read both again.
  let buf = null;
  for (let i = 0; i < 3 && !buf; i++) {
    if (i) { await new Promise((ok) => setTimeout(ok, 10000)); m = await manifest(); }
    const b = await get('/mirror/site.tar.gz');
    if (b.length === m.size && createHash('sha256').update(b).digest('hex') === m.sha256) buf = b;
  }
  if (!buf) throw new Error('package does not match its manifest');
  writeFileSync(tar, buf);
  const next = join(tmp, 'site');
  mkdirSync(next);
  execFileSync('tar', ['-xzf', tar, '-C', next, '--no-same-owner', '--no-same-permissions']);
  const files = walk(next);
  const html = files.filter((f) => f.endsWith('.html')).length;
  if (!existsSync(join(next, 'index.html')) || html < 100) throw new Error(`package looks incomplete: ${html} pages`);
  if (prev && prev.html && html < prev.html * 0.5) throw new Error(`only ${html} pages, the mirror has ${prev.html}`);
  for (const p of ['admin', 'team', 'fonts/GeneralSans-Medium.woff2']) if (existsSync(join(next, p))) throw new Error('must not be in the mirror: ' + p);
  for (const f of files) if (/\.(html|js|json|css|txt|xml|svg|md|webmanifest)$/.test(f) && SECRET.test(readFileSync(f, 'utf8'))) throw new Error('secret-looking string in ' + f.slice(next.length));

  // Dated download counts: live when they look right, else the ones already on the mirror, else the packaged ones.
  let body = null;
  try {
    const c = JSON.parse((await get('/api/copies.json')).toString('utf8'));
    const n = c && c.counts && !Array.isArray(c.counts) ? Object.keys(c.counts).length : 0;
    if (!n) throw new Error('no counts');
    const counts = {};
    for (const [slug, v] of Object.entries(c.counts)) if (/^[a-z0-9-]{1,80}$/.test(slug)) counts[slug] = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
    body = JSON.stringify({ counts, counted: 'one per visitor per bot per day', updated_at: typeof c.updated_at === 'string' ? c.updated_at : new Date().toISOString(), snapshot: true });
  } catch (e) {
    console.warn('counts: kept the previous snapshot (' + e.message + ')');
    if (existsSync(join(SITE, 'api/copies.json'))) body = readFileSync(join(SITE, 'api/copies.json'), 'utf8');
  }
  if (body) for (const f of ['copies.json', 'downloads.json']) writeFileSync(join(next, 'api', f), body);

  writeFileSync(join(next, 'mirror-source.json'), JSON.stringify({ commit: m.commit, html, pulled_at: new Date().toISOString() }) + '\n');
  writeFileSync(join(next, 'last-published.txt'), `${new Date().toISOString().slice(0, 19)}Z ${m.commit}\n`);
  rmSync(SITE, { recursive: true, force: true });
  cpSync(next, SITE, { recursive: true });
  console.log(`mirror of ${short()}: ${files.length} files, ${html} pages`);
  done(true, short());
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
