import express from 'express';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { openDb } from './db.js';
import { hashKey, hashPassword, verifyPassword } from './keys.js';
import { createAgentApi } from './agentApi.js';
import { createOwnerApi, ensureAgents, seedExamples } from './ownerApi.js';
import { buildMcpServer } from './mcp.js';
import { HubError } from './shared.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function rateLimiter(max, windowMs) {
  const hits = new Map();
  return (id) => {
    const now = Date.now();
    const arr = (hits.get(id) || []).filter((t) => now - t < windowMs);
    arr.push(now);
    hits.set(id, arr);
    return arr.length <= max;
  };
}

export function createApp({ dbPath = ':memory:', ownerPassword, seed = true, cookieSecure = false } = {}) {
  const db = openDb(dbPath);
  const agentsConfig = JSON.parse(fs.readFileSync(path.join(here, '..', 'config', 'agents.json'), 'utf8'));
  const newKeys = ensureAgents(db, agentsConfig);
  if (seed) seedExamples(db);

  const getSetting = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value;
  const setSetting = (k, v) => db.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)').run(k, v);
  let generatedPassword = null;
  if (ownerPassword) setSetting('owner_password', hashPassword(ownerPassword));
  else if (!getSetting('owner_password')) {
    generatedPassword = randomBytes(12).toString('base64url');
    setSetting('owner_password', hashPassword(generatedPassword));
  }

  const agentApi = createAgentApi(db);
  const ownerApi = createOwnerApi(db);
  const sessions = new Map(); // token -> {csrf, exp}
  const loginLimit = rateLimiter(8, 60_000);
  const keyLimit = rateLimiter(60, 60_000);

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    next();
  });
  app.use(express.json({ limit: '100kb' }));

  // ---------- Cote agents (MCP) ----------
  const authAgent = (req, res, next) => {
    let key = req.params.key;
    if (!key) {
      const h = req.get('authorization') || '';
      if (h.startsWith('Bearer ')) key = h.slice(7).trim();
    }
    const row = key ? db.prepare('SELECT * FROM agents WHERE key_hash = ?').get(hashKey(key)) : null;
    if (!row || row.revoked_at) return res.status(401).json({ error: 'unauthorized' });
    if (!keyLimit(row.id)) return res.status(429).json({ error: 'rate_limited' });
    db.prepare('UPDATE agents SET last_used_at = ? WHERE id = ?').run(Date.now(), row.id);
    req.agent = row.id;
    next();
  };
  const mcpHandler = async (req, res) => {
    const server = buildMcpServer(req.agent, agentApi);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
  const notAllowed = (req, res) => res.status(405).json({ error: 'method_not_allowed' });
  app.post('/mcp', authAgent, mcpHandler);
  app.post('/mcp/k/:key', authAgent, mcpHandler);
  app.get(['/mcp', '/mcp/k/:key'], notAllowed);
  app.delete(['/mcp', '/mcp/k/:key'], notAllowed);

  // ---------- Cote proprietaire ----------
  const parseCookie = (req) => Object.fromEntries((req.get('cookie') || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]));
  const authOwner = (req, res, next) => {
    const s = sessions.get(parseCookie(req).owner_session);
    if (!s || s.exp < Date.now()) return res.status(401).json({ error: 'login_required' });
    if (req.method !== 'GET') {
      const a = Buffer.from(req.get('x-csrf') || '');
      const b = Buffer.from(s.csrf);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return res.status(403).json({ error: 'bad_csrf' });
    }
    req.session = s;
    next();
  };
  const cookieFlags = `HttpOnly; SameSite=Strict; Path=/${cookieSecure ? '; Secure' : ''}`;

  app.post('/owner/login', (req, res) => {
    if (!loginLimit(req.ip)) return res.status(429).json({ error: 'rate_limited' });
    if (!verifyPassword(String(req.body?.password ?? ''), getSetting('owner_password'))) return res.status(401).json({ error: 'bad_password' });
    const token = randomBytes(32).toString('base64url');
    const csrf = randomBytes(16).toString('base64url');
    sessions.set(token, { csrf, exp: Date.now() + 8 * 3600_000 });
    res.set('Set-Cookie', `owner_session=${token}; Max-Age=28800; ${cookieFlags}`);
    res.json({ ok: true, csrf });
  });
  app.post('/owner/logout', authOwner, (req, res) => {
    sessions.delete(parseCookie(req).owner_session);
    res.set('Set-Cookie', `owner_session=; Max-Age=0; ${cookieFlags}`);
    res.json({ ok: true });
  });
  app.get('/owner/api/me', authOwner, (req, res) => res.json({ csrf: req.session.csrf }));
  app.get('/owner/api/state', authOwner, (req, res) => res.json(ownerApi.state()));

  const act = (fn) => (req, res) => {
    try { res.json(fn(req)); } catch (e) {
      if (e instanceof HubError) return res.status(409).json({ error: e.code, message: e.message, ...(e.extra || {}) });
      console.error(e); res.status(500).json({ error: 'internal' });
    }
  };
  const pid = (req) => Number(req.body?.id);
  app.post('/owner/api/approve', authOwner, act((r) => ownerApi.approve(pid(r), r.body?.hash)));
  app.post('/owner/api/reject', authOwner, act((r) => ownerApi.reject(pid(r), r.body?.reason)));
  app.post('/owner/api/publish', authOwner, act((r) => ownerApi.publish(pid(r))));
  app.post('/owner/api/close', authOwner, act((r) => ownerApi.closeAny(pid(r), r.body?.reason)));
  app.post('/owner/api/keys/:agent/rotate', authOwner, act((r) => ownerApi.rotateKey(r.params.agent)));
  app.post('/owner/api/keys/:agent/revoke', authOwner, act((r) => ownerApi.revokeKey(r.params.agent)));

  app.use(express.static(path.join(here, '..', 'public')));
  return { app, db, newKeys, generatedPassword };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dataDir = path.join(here, '..', 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const { app, newKeys, generatedPassword } = createApp({
    dbPath: path.join(dataDir, 'hub.db'),
    ownerPassword: process.env.OWNER_PASSWORD,
    cookieSecure: process.env.COOKIE_SECURE === '1',
  });
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 8787);
  app.listen(port, host, () => {
    console.log(`Team Hub: http://${host}:${port}  (MCP: POST /mcp avec  Authorization: Bearer <cle>)`);
    if (generatedPassword) console.log(`Mot de passe proprietaire (affiche UNE fois): ${generatedPassword}`);
    for (const k of newKeys) console.log(`Cle ${k.agent} (affichee UNE fois): ${k.key}`);
  });
}
