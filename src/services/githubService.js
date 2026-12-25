// Read-only GitHub repository connection, used to ground document drafts in a product's code and docs.
// The user's fine-grained token is AES-256-GCM encrypted at rest and is never returned or logged.
const crypto = require('crypto');
const { prisma } = require('../config/database');
const { AppError } = require('../utils/AppError');

const API = 'https://api.github.com';
const MAX_FILES = 30;
const MAX_FILE_CHARS = 8000;
const MAX_TOTAL_CHARS = 70000;
const MAX_BLOB_BYTES = 200000;

function cipherKey() {
  if (!process.env.ENCRYPTION_KEY) throw new AppError('GitHub connection is not configured on this server.', 503);
  return crypto.createHash('sha256').update(process.env.ENCRYPTION_KEY).digest();
}
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', cipherKey(), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map(b => b.toString('base64')).join('.');
}
function decrypt(value) {
  const [iv, tag, data] = value.split('.').map(p => Buffer.from(p, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', cipherKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

// Errors use 400/502, never 401: the web app treats 401 as "your NexGenLife session expired".
async function gh(token, path) {
  let resp;
  try {
    resp = await fetch(API + path, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'NexGenLife' },
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new AppError('Could not reach GitHub. Please try again.', 502);
  }
  if (resp.ok) return resp.json();
  if (resp.status === 401) throw new AppError('GitHub rejected the token. It may have expired or been revoked; please reconnect.', 400, 'GITHUB_TOKEN_INVALID');
  if (resp.status === 403 || resp.status === 429) throw new AppError('GitHub refused the request (permission or rate limit). Check the token has Contents: Read-only access.', 400);
  if (resp.status === 404) throw new AppError('Repository not found, or the token has no access to it.', 400);
  if (resp.status === 409) throw new AppError('That repository is empty.', 400);
  throw new AppError('GitHub request failed. Please try again.', 502);
}

const where = userId => ({ userId_provider: { userId, provider: 'GITHUB' } });

async function connect(userId, token) {
  const me = await gh(token, '/user');
  const data = {
    providerAccountId: `repo:${userId}`, // per user, so two accounts may connect the same GitHub identity
    accessToken: encrypt(token),
    scope: 'repo-read',
    profileData: { login: me.login },
  };
  await prisma.oAuthAccount.upsert({ where: where(userId), create: { userId, provider: 'GITHUB', ...data }, update: data });
  return { connected: true, login: me.login };
}

async function record(userId) {
  const r = await prisma.oAuthAccount.findUnique({ where: where(userId) });
  return r && r.scope === 'repo-read' ? r : null;
}
async function status(userId) {
  const r = await record(userId);
  return r ? { connected: true, login: r.profileData?.login } : { connected: false };
}
async function disconnect(userId) {
  await prisma.oAuthAccount.deleteMany({ where: { userId, provider: 'GITHUB', scope: 'repo-read' } });
}
async function tokenFor(userId) {
  const r = await record(userId);
  if (!r) throw new AppError('Connect GitHub first.', 400);
  return decrypt(r.accessToken);
}
async function listRepos(userId) {
  const repos = await gh(await tokenFor(userId), '/user/repos?per_page=100&sort=updated');
  return repos.map(r => ({ fullName: r.full_name, private: r.private }));
}

// ── Choosing what to read ────────────────────────────────────────────────────
const SKIP_DIR = /(^|\/)(node_modules|vendor|dist|build|out|target|coverage|\.git|\.next|Pods|__pycache__|venv|\.venv)\//i;
const SKIP_SECRET = /(^|\/)(\.env[^/]*|[^/]*\.(pem|key|p12|pfx|keystore|jks|mobileprovision|tfstate|tfvars)|id_(rsa|ed25519)[^/]*|[^/]*(secret|credential|service[-_]?account)[^/]*\.(json|ya?ml|txt|ini|properties|xml)|\.npmrc|\.netrc)$/i;
const TEXT = /\.(md|mdx|rst|txt|adoc|json|ya?ml|toml|xml|gradle|js|jsx|ts|tsx|py|java|kt|swift|c|h|cc|cpp|hpp|cs|go|rs|rb|php|m|sql|proto|feature|prisma)$/i;
const NOISE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|[^/]*\.min\.[a-z]+|[^/]*\.map)$/i;

function score(path) {
  const p = path.toLowerCase();
  if (/^readme/.test(p)) return 100;
  if (/(intended.?use|indication|requirement|srs|risk|hazard|architecture|design|verification|validation|cyber|security|threat|clinical|label|predicate|510)/.test(p) && /\.(md|mdx|rst|txt|adoc)$/.test(p)) return 90;
  if (/(^|\/)(docs?|regulatory|quality|qms)\//.test(p)) return 70;
  if (/(^|\/)(package\.json|requirements\.txt|pyproject\.toml|pom\.xml|build\.gradle|go\.mod|cargo\.toml|podfile|gemfile)$/.test(p)) return 65;
  if (/(^|\/)readme/.test(p)) return 60;
  if (/(^|\/)(tests?|__tests__|spec)\//.test(p) || /\.(test|spec)\.|\.feature$/.test(p)) return 40;
  if (/(^|\/)(src|app|lib|server|firmware)\//.test(p)) return 30;
  return 10;
}

function selectFiles(tree) {
  return tree
    .filter(f => f.type === 'blob' && f.size > 0 && f.size <= MAX_BLOB_BYTES && TEXT.test(f.path)
      && !SKIP_DIR.test(f.path) && !SKIP_SECRET.test(f.path) && !NOISE.test(f.path))
    .sort((a, b) => score(b.path) - score(a.path) || a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path))
    .slice(0, MAX_FILES);
}

// Best effort: catches common credential shapes that were committed into ordinary files.
function redact(text) {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED KEY]')
    .replace(/\b(AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|(sk|rk)_(live|test)_[A-Za-z0-9]{10,}|nxr_sk_[A-Za-z0-9_-]{8,}|whsec_[A-Za-z0-9]{10,})/g, '[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:\/@'"]+:)[^\s@'"]+@/gi, '$1[REDACTED]@')
    .replace(/((?:password|passwd|secret|token|api[_-]?key|private[_-]?key)[A-Za-z0-9_-]*["']?\s*[:=]\s*)(["'])[^"'\n]{6,}\2/gi, '$1$2[REDACTED]$2');
}

/** Reads the most relevant files of a repository at its current default-branch commit. */
async function readRepo(userId, fullName, maxChars = MAX_TOTAL_CHARS) {
  const totalLimit = Math.min(maxChars, MAX_TOTAL_CHARS);
  const fileLimit = Math.min(MAX_FILE_CHARS, Math.max(1500, Math.floor(totalLimit / 6)));
  const token = await tokenFor(userId);
  const [owner, name] = String(fullName).split('/');
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const repo = await gh(token, base);
  const commit = await gh(token, `${base}/commits/${encodeURIComponent(repo.default_branch)}`);
  const tree = await gh(token, `${base}/git/trees/${commit.commit.tree.sha}?recursive=1`);
  const chosen = selectFiles(tree.tree || []);

  const blobs = [];
  for (let i = 0; i < chosen.length; i += 6) {
    blobs.push(...await Promise.all(chosen.slice(i, i + 6).map(f => gh(token, `${base}/git/blobs/${f.sha}`))));
  }

  const files = [];
  let total = 0;
  for (let i = 0; i < chosen.length && totalLimit - total > 300; i++) {
    const raw = Buffer.from(blobs[i].content || '', 'base64').toString('utf8');
    if (raw.includes('\u0000')) continue;
    const clean = redact(raw);
    const text = clean.slice(0, Math.min(fileLimit, totalLimit - total));
    total += text.length + chosen[i].path.length + 40;
    files.push({ path: chosen[i].path, text, truncated: text.length < clean.length });
  }
  if (!files.length) throw new AppError('No readable source or documentation files were found in that repository.', 400);
  return { fullName: repo.full_name, sha: commit.sha.slice(0, 7), files, totalFiles: (tree.tree || []).filter(f => f.type === 'blob').length };
}

module.exports = { connect, status, disconnect, listRepos, readRepo, selectFiles, redact, encrypt, decrypt };
