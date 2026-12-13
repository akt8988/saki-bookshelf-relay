// saki-bookshelf-relay
// 「私の本棚」の登録・削除の受け口。
// 登録：タイトルを受け取り、GitHubリポジトリの data/pending.json に追記する。
// 削除：本のIDを受け取り、data/books.json から外して data/deleted.json（ゴミ箱）へ移す。
// 鍵（GitHubトークン）は環境変数 GITHUB_TOKEN にだけ置く。

const http = require('http');

const TOKEN = process.env.GITHUB_TOKEN;
const OWNER = process.env.GH_OWNER || 'akt8988';
const REPO = process.env.GH_REPO || 'saki-bookshelf';
const PENDING_PATH = 'data/pending.json';
const BOOKS_PATH = 'data/books.json';
const DELETED_PATH = 'data/deleted.json';
const ALLOWED_ORIGIN = 'https://akt8988.github.io';
const PORT = process.env.PORT || 3000;

if (!TOKEN) {
  console.error('GITHUB_TOKEN is not set');
  process.exit(1);
}

// ---- simple rate limit: 30 requests / hour / IP ----
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  const list = (hits.get(ip) || []).filter(t => now - t < hour);
  list.push(now);
  hits.set(ip, list);
  return list.length > 30;
}

// ---- GitHub Contents API ----
async function gh(path, opts = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...opts,
    headers: {
      'Authorization': `Bearer ${TOKEN}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'saki-bookshelf-relay',
      ...(opts.headers || {}),
    },
  });
  return res;
}

async function getJson(path, fallback) {
  const res = await gh(`/repos/${OWNER}/${REPO}/contents/${path}`);
  if (res.status === 404) return { value: fallback, sha: null };
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
  const data = await res.json();
  const text = Buffer.from(data.content, 'base64').toString('utf-8');
  let value;
  try { value = JSON.parse(text); } catch { value = fallback; }
  return { value, sha: data.sha };
}

async function putJson(path, value, sha, message) {
  const body = {
    message,
    content: Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf-8').toString('base64'),
  };
  if (sha) body.sha = sha;
  const res = await gh(`/repos/${OWNER}/${REPO}/contents/${path}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`PUT ${path} failed: ${res.status}`);
}

// ---- register ----
async function appendTitle(title) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { value, sha } = await getJson(PENDING_PATH, []);
    const list = Array.isArray(value) ? value : [];
    list.push({ title, at: new Date().toISOString() });
    try {
      await putJson(PENDING_PATH, list, sha, 'Add pending book title');
      return;
    } catch (e) {
      if (attempt === 1) throw e; // retry once with a fresh sha
    }
  }
}

// ---- delete (soft: move to trash file) ----
async function deleteBook(id) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { value: data, sha } = await getJson(BOOKS_PATH, null);
    if (!data || !Array.isArray(data.books)) throw new Error('books.json unreadable');
    const idx = data.books.findIndex(b => b && b.id === id);
    if (idx === -1) return 'notfound';
    const [book] = data.books.splice(idx, 1);
    if (attempt === 0) {
      // trash first, so the record survives even if the removal write fails
      const trash = await getJson(DELETED_PATH, []);
      const trashList = Array.isArray(trash.value) ? trash.value : [];
      trashList.push({ ...book, deletedAt: new Date().toISOString() });
      await putJson(DELETED_PATH, trashList, trash.sha, 'Move book to trash');
    }
    try {
      await putJson(BOOKS_PATH, data, sha, 'Remove book from shelf');
      return 'ok';
    } catch (e) {
      if (attempt === 1) throw e; // retry once with a fresh sha (trash write is skipped on retry)
    }
  }
}

// ---- HTTP server ----
function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 4096) { reject(new Error('too big')); req.destroy(); }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders() };
  const send = (code, obj) => { res.writeHead(code, headers); res.end(JSON.stringify(obj)); };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers);
    res.end();
    return;
  }

  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
    send(200, { ok: true });
    return;
  }

  if (req.method === 'POST' && (url.pathname === '/api/bookshelf/submit' || url.pathname === '/api/bookshelf/delete')) {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
    if (rateLimited(ip)) { send(429, { ok: false, error: 'too many requests' }); return; }
    let parsed = {};
    try { parsed = JSON.parse(await readBody(req)); } catch { /* handled below */ }

    if (url.pathname === '/api/bookshelf/submit') {
      const title = String(parsed.title || '').trim();
      if (!title || title.length > 200 || /[\u0000-\u001F\u007F]/.test(title)) {
        send(400, { ok: false, error: 'invalid title' });
        return;
      }
      try {
        await appendTitle(title);
        send(200, { ok: true });
      } catch (e) {
        console.error('append failed:', e.message);
        send(502, { ok: false, error: 'storage failed' });
      }
      return;
    }

    // delete
    const id = String(parsed.id || '').trim();
    if (!/^\d{13}$/.test(id)) {
      send(400, { ok: false, error: 'invalid id' });
      return;
    }
    try {
      const result = await deleteBook(id);
      if (result === 'notfound') { send(404, { ok: false, error: 'not found' }); return; }
      send(200, { ok: true });
    } catch (e) {
      console.error('delete failed:', e.message);
      send(502, { ok: false, error: 'storage failed' });
    }
    return;
  }

  send(404, { ok: false, error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`saki-bookshelf-relay listening on ${PORT}`);
});
