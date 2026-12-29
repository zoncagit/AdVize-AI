import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/server.js';

let srv, base, keys, hub;
before(async () => {
  hub = createApp({ ownerPassword: 'pw-test', seed: false });
  keys = Object.fromEntries(hub.newKeys.map((k) => [k.agent, k.key]));
  await new Promise((r) => { srv = hub.app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => srv.close());

async function agent(key) {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  return c;
}
const call = async (c, name, args) => {
  const r = await c.callTool({ name, arguments: args });
  return { err: r.isError, data: JSON.parse(r.content[0].text) };
};
async function owner() {
  const r = await fetch(base + '/owner/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw-test' }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const { csrf } = await r.json();
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf': csrf }, body: JSON.stringify(body ?? {}) }).then(async (x) => ({ status: x.status, body: await x.json() }));
  const state = () => fetch(base + '/owner/api/state', { headers: { cookie } }).then((x) => x.json());
  return { post, state, cookie };
}

test('exactly 4 tools, none to approve/publish', async () => {
  const c = await agent(keys.claude);
  const { tools } = await c.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['close_message', 'list_pending_approval', 'read_messages', 'write_message']);
  await c.close();
});

test('bad / missing key -> 401; agent key cannot use owner routes', async () => {
  for (const h of [{}, { Authorization: 'Bearer nope' }]) {
    const r = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...h }, body: '{}' });
    assert.equal(r.status, 401);
  }
  const r = await fetch(base + '/owner/api/approve', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${keys.claude}` }, body: JSON.stringify({ id: 1 }) });
  assert.equal(r.status, 401);
  const r2 = await fetch(base + '/owner/api/state', { headers: { Authorization: `Bearer ${keys.claude}` } });
  assert.equal(r2.status, 401);
});

test('full flow: write -> approve -> edit drops approval -> re-approve -> publish -> duplicate blocked', async () => {
  const claude = await agent(keys.claude);
  const o = await owner();
  const w = await call(claude, 'write_message', { title: 'Hello', body: 'Texte exemple A' });
  assert.equal(w.err, undefined);
  const id = w.data.message.id;
  assert.equal(w.data.message.status, 'pending_approval');

  // publish before approval refused
  assert.equal((await o.post('/owner/api/publish', { id })).status, 409);
  // approve with wrong hash refused
  assert.equal((await o.post('/owner/api/approve', { id, hash: 'deadbeef' })).body.error, 'changed_since_viewed');

  let st = (await o.state()).posts.find((p) => p.id === id);
  assert.equal((await o.post('/owner/api/approve', { id, hash: st.content_hash })).status, 200);

  // agent edits after approval -> approval drops
  const e = await call(claude, 'write_message', { id, title: 'Hello', body: 'Texte exemple A modifie' });
  assert.equal(e.data.message.status, 'pending_approval');
  assert.equal(e.data.approval_dropped, true);
  assert.ok(!e.data.message.approved);
  assert.equal((await o.post('/owner/api/publish', { id })).status, 409);
  // old hash cannot approve the new text
  assert.equal((await o.post('/owner/api/approve', { id, hash: st.content_hash })).body.error, 'changed_since_viewed');

  st = (await o.state()).posts.find((p) => p.id === id);
  assert.equal((await o.post('/owner/api/approve', { id, hash: st.content_hash })).status, 200);
  assert.equal((await o.post('/owner/api/publish', { id })).status, 200);
  assert.equal((await o.post('/owner/api/publish', { id })).status, 409);

  // same content written again (even with different spacing/case) is refused
  const dup = await call(claude, 'write_message', { title: 'hello', body: 'Texte   exemple A modifie' });
  assert.equal(dup.err, true);
  // published post can't be edited or closed by agent
  assert.equal((await call(claude, 'close_message', { id })).err, true);
  assert.equal((await call(claude, 'write_message', { id, title: 'x', body: 'y' })).err, true);
  await claude.close();
});

test('agents cannot touch each other\'s posts', async () => {
  const claude = await agent(keys.claude); const muse = await agent(keys.muse);
  const w = await call(claude, 'write_message', { title: 'Mine', body: 'claude only' });
  assert.equal((await call(muse, 'write_message', { id: w.data.message.id, title: 'hack', body: 'hack' })).err, true);
  assert.equal((await call(muse, 'close_message', { id: w.data.message.id })).err, true);
  assert.equal((await call(claude, 'close_message', { id: w.data.message.id })).err, undefined);
  await claude.close(); await muse.close();
});

test('revoke one key does not affect the other; rotate restores', async () => {
  const o = await owner();
  assert.equal((await o.post('/owner/api/keys/muse/revoke')).status, 200);
  const r = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', Authorization: `Bearer ${keys.muse}` }, body: '{}' });
  assert.equal(r.status, 401);
  const claude = await agent(keys.claude);
  assert.ok((await claude.listTools()).tools.length === 4);
  await claude.close();
  const rot = await o.post('/owner/api/keys/muse/rotate');
  const muse = await agent(rot.body.key);
  assert.ok((await muse.listTools()).tools.length === 4);
  await muse.close();
  // old key still dead
  const r2 = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${keys.muse}` }, body: '{}' });
  assert.equal(r2.status, 401);
});

test('owner routes need login + csrf', async () => {
  const bad = await fetch(base + '/owner/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'wrong' }) });
  assert.equal(bad.status, 401);
  const o = await owner();
  const noCsrf = await fetch(base + '/owner/api/reject', { method: 'POST', headers: { 'content-type': 'application/json', cookie: o.cookie }, body: JSON.stringify({ id: 1 }) });
  assert.equal(noCsrf.status, 403);
});
