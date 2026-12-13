// saki-bookshelf-relay
// 「私の本棚」の登録受け口。タイトルを受け取り、GitHubリポジトリの
// data/pending.json に追記するだけの小さなサーバー。
// 鍵（GitHubトークン）は環境変数 GITHUB_TOKEN にだけ置く。

const http = require('http');

const TOKEN = process.env.GITHUB_TOKEN;
const OWNER = process.env.GH_OWNER || 'akt8988';
const REPO = process.env.GH_REPO || 'saki-bookshelf';
const PENDING_PATH = 'data/pending.json';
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

async function getPending() {
  const res = await gh(`/repos/${OWNER}/${REPO}/contents/${PENDING_PATH}`);
  if (res.status === 404) return { list: [], sha: null };
  if (!res.ok) throw new Error(`GET pending failed: ${res.status}`);
  const data = await res.json();
  const text = Buffer.from(data.content, 'base64').toString('utf-8');
  let list;
  try { list = JSON.parse(text); } catch { list = []; }
  if (!Array.isArray(list)) list = [];
  return { list, sha: data.sha };
}

async function putPending(list, sha) {
  const body = {
    message: 'Add pending book title',
    content: Buffer.from(JSON.stringify(list, null, 2) + '\n', 'utf-8').toString('base64'),
  };
  if (sha) body.sha = sha;
  const res = await gh(`/repos/${OWNER}/${REPO}/contents/${PENDING_PATH}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`PUT pending failed: ${res.status}`);
}

async function appendTitle(title) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { list, sha } = await getPending();
    list.push({ title, at: new Date().toISOString() });
    try {
      await putPending(list, sha);
      return;
    } catch (e) {
      if (attempt === 1) throw e; // retry once with a fresh sha
    }
  }
}

// ---- HTTP server ----
function corsHeaders(req) {
  const origin = req.headers.origin;
  return {
    'Access-Control-Allow-Origin': origin === ALLOWED_ORIGIN ? ALLOWED_ORIGIN : ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}

const server = http.createServer((req, res) => {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(req) };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers);
    res.end();
    return;
  }

  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
    res.writeHead(200, headers);
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/bookshelf/submit') {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
    if (rateLimited(ip)) {
      res.writeHead(429, headers);
      res.end(JSON.stringify({ ok: false, error: 'too many requests' }));
      return;
    }
    let body = '';
    let tooBig = false;
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 4096) { tooBig = true; req.destroy(); }
    });
    req.on('end', async () => {
      if (tooBig) return;
      let title = '';
      try {
        const parsed = JSON.parse(body);
        title = String(parsed.title || '').trim();
      } catch { /* handled below */ }
      if (!title || title.length > 200 || /[\u0000-\u001F\u007F]/.test(title)) {
        res.writeHead(400, headers);
        res.end(JSON.stringify({ ok: false, error: 'invalid title' }));
        return;
      }
      try {
        await appendTitle(title);
        res.writeHead(200, headers);
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        console.error('append failed:', e.message);
        res.writeHead(502, headers);
        res.end(JSON.stringify({ ok: false, error: 'storage failed' }));
      }
    });
    return;
  }

  res.writeHead(404, headers);
  res.end(JSON.stringify({ ok: false, error: 'not found' }));
});

server.listen(PORT, () => {
  console.log(`saki-bookshelf-relay listening on ${PORT}`);
});
