// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Patches of the world editor: anybody sends one (a retry is kept once, its
 * uploader may send a new revision, nobody else may take the id), the checks
 * of the file and of what the upload says of it, the limits, the admin's
 * list / state / report / delete, the list of applied patches for everybody.
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createAccount } from '../src/services.ts';
import { api, startServer, type TestServer } from './helpers.ts';

let srv: TestServer;
let base: string;
let admin: string;
let user: string;
let other: string;

const newId = () => 'p-' + Math.random().toString(36).slice(2, 12) + 'Ab_';

const doc = (id: string, over: Record<string, unknown> = {}) => ({
  fspatch: 1, id, title: 'Schulstraße: Tempo 30', author: 'Bea', created: '2026-12-02T18:30:00Z', game: '2.2.0', licence: 'CC0-1.0',
  base: [{ region: '', generated: '2026-11-12T10:00:00Z', patched: '' }], box: [100, -400, 300, -200], tiles: ['0_-1'], chunks: ['0_-1'],
  needs: ['net'],
  ops: [
    { op: 'set', t: { k: 'edge', n: 12, at: [120, -300, 150, -300, 180, -300], len: 60 }, v: { mf: 30 }, was: { mf: 50 } },
    { op: 'add', id: '1', k: 'sign', v: { x: 121, z: -301, yaw: 0, s: ['274-30'] } },
  ],
  ...over,
});

/** the container as the game writes it: "FSB1" | u32 length | JSON (padded to 4) | payload */
function container(d: Record<string, unknown>, payload: Buffer): Buffer {
  let text = JSON.stringify({ ...d, sections: { 'asset:a1': { type: 'u8', offset: 0, length: payload.length } } });
  while (Buffer.byteLength(text) % 4) text += ' ';
  const head = Buffer.alloc(8);
  head.write('FSB1', 'latin1');
  head.writeUInt32LE(Buffer.byteLength(text), 4);
  return Buffer.concat([head, Buffer.from(text), payload]);
}

function form(meta: unknown, file: Buffer | null): FormData {
  const f = new FormData();
  if (meta !== null) f.append('meta', typeof meta === 'string' ? meta : JSON.stringify(meta));
  if (file) f.append('file', new Blob([new Uint8Array(file)]), 'x.fspatch.json');
  return f;
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function send(d: Record<string, unknown>, opts: { token?: string; meta?: Record<string, unknown>; file?: Buffer } = {}) {
  const file = opts.file ?? Buffer.from(JSON.stringify(d));
  const meta = { id: d.id, title: d.title, region: 'kassel', game: '2.2.0', licence: 'CC0-1.0', ops: (d.ops as unknown[]).length, bytes: file.length, sha256: sha(file), ...opts.meta };
  return api(base, 'POST', '/api/v1/patches', { token: opts.token, body: form(meta, file) });
}

before(async () => {
  srv = await startServer({ FAHRSIM_PATCHES_PER_HOUR: '40', FAHRSIM_PATCH_BYTES: '200000', FAHRSIM_PATCH_STORE_BYTES: '300000' });
  base = srv.base;
  admin = srv.admin;
  user = createAccount(srv.app.db, srv.app.config.pepper, 'Bea').token;
  other = createAccount(srv.app.db, srv.app.config.pepper, 'Cem').token;
});
after(async () => { await srv.stop(); });

describe('patches', () => {
  const mine = newId();
  const guest = newId();

  test('info names the capability, the limits and the licences', async () => {
    const r = await api(base, 'GET', '/api/v1/info');
    assert.ok(r.body.capabilities.includes('patches'));
    assert.equal(r.body.limits.patchBytes, 200000);
    assert.equal(r.body.limits.patchOps, 50000);
    assert.deepEqual(r.body.patchLicences, ['CC0-1.0']);
  });

  test('an account sends a patch; the same file again is kept once; a changed file is a new revision', async () => {
    const d = doc(mine);
    let r = await send(d, { token: user });
    assert.equal(r.status, 201);
    assert.equal(r.body.patch.id, mine);
    assert.equal(r.body.patch.accountName, 'Bea');
    assert.equal(r.body.patch.author, 'Bea');
    assert.equal(r.body.patch.title, 'Schulstraße: Tempo 30');
    assert.equal(r.body.patch.region, 'kassel');
    assert.equal(r.body.patch.ops, 2);
    assert.deepEqual(r.body.patch.box, [100, -400, 300, -200]);
    assert.equal(r.body.patch.state, 'new');
    assert.equal(r.body.patch.revision, 1);
    assert.equal(r.body.patch.file, mine + '.fspatch.json');
    r = await send(d, { token: user });
    assert.equal(r.status, 200);
    assert.equal(r.body.patch.revision, 1);
    // the admin had a word on it; a new revision begins the review again
    await api(base, 'PATCH', `/api/v1/patches/${mine}`, { token: admin, json: { state: 'rejected', note: 'Bitte das Schild drehen' } });
    const d2 = doc(mine, { ops: [...(d.ops as unknown[]), { op: 'del', t: { k: 'tree', at: [130, -310] } }] });
    r = await send(d2, { token: user });
    assert.equal(r.status, 200);
    assert.equal(r.body.revised, true);
    assert.equal(r.body.patch.revision, 2);
    assert.equal(r.body.patch.ops, 3);
    assert.equal(r.body.patch.state, 'new');
    assert.equal(r.body.patch.note, 'Bitte das Schild drehen');
    // one file in the store, and it is the new one
    assert.equal(readdirSync(join(srv.dataDir, 'patches')).length, 1);
    r = await api(base, 'GET', `/api/v1/patches/${mine}/file`, { token: user });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/octet-stream');
    assert.deepEqual(JSON.parse(r.body.toString('utf8')), d2);
    assert.match(r.headers.get('content-disposition') ?? '', new RegExp(mine + '\\.fspatch\\.json'));
  });

  test('nobody else takes an id; a guest sends, and cannot revise', async () => {
    let r = await send(doc(mine, { title: 'Meins' }), { token: other });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'id_taken');
    r = await send(doc(mine, { title: 'Meins' }));
    assert.equal(r.status, 409);
    const g = doc(guest);
    r = await send(g);
    assert.equal(r.status, 201);
    assert.equal(r.body.patch.account, null);
    r = await send(g);
    assert.equal(r.status, 200);
    r = await send(doc(guest, { title: 'anders' }));
    assert.equal(r.status, 409);
  });

  test('who sees what', async () => {
    let r = await api(base, 'GET', '/api/v1/patches?mine=1', { token: user });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.patches.map((x: any) => x.id), [mine]);
    assert.equal((await api(base, 'GET', '/api/v1/patches?mine=1')).status, 401);
    assert.equal((await api(base, 'GET', '/api/v1/patches', { token: user })).status, 403);
    assert.equal((await api(base, 'GET', '/api/v1/patches')).status, 401);
    // somebody else's patch is "not there" for an account; the admin reads every one
    assert.equal((await api(base, 'GET', `/api/v1/patches/${mine}`, { token: other })).status, 404);
    assert.equal((await api(base, 'GET', `/api/v1/patches/${mine}/file`, { token: other })).status, 404);
    assert.equal((await api(base, 'GET', `/api/v1/patches/${mine}`)).status, 401);
    assert.equal((await api(base, 'GET', `/api/v1/patches/${mine}`, { token: user })).body.patch.id, mine);
    assert.equal((await api(base, 'GET', `/api/v1/patches/${guest}/file`, { token: admin })).status, 200);
    assert.equal((await api(base, 'GET', '/api/v1/patches/p-nosuchpatch', { token: admin })).status, 404);
    r = await api(base, 'GET', '/api/v1/patches', { token: admin });
    assert.equal(r.body.total, 2);
    assert.deepEqual(r.body.patches.map((x: any) => x.id).sort(), [guest, mine].sort());
    r = await api(base, 'GET', '/api/v1/patches?region=kassel&state=new&bbox=0,-500,150,-350&limit=1', { token: admin });
    assert.equal(r.body.patches.length, 1);
    r = await api(base, 'GET', '/api/v1/patches?bbox=5000,5000,6000,6000', { token: admin });
    assert.equal(r.body.patches.length, 0);
    assert.equal((await api(base, 'GET', '/api/v1/patches?region=bremen', { token: admin })).body.patches.length, 0);
    assert.equal((await api(base, 'GET', '/api/v1/patches?state=fine', { token: admin })).status, 400);
    assert.equal((await api(base, 'GET', '/api/v1/patches?bbox=1,2,3', { token: admin })).status, 400);
  });

  test('the admin reviews: state, note, the report, the list of applied patches', async () => {
    assert.equal((await api(base, 'PATCH', `/api/v1/patches/${mine}`, { token: user, json: { state: 'accepted' } })).status, 403);
    assert.equal((await api(base, 'PATCH', `/api/v1/patches/${mine}`, { token: admin, json: { state: 'great' } })).status, 400);
    let r = await api(base, 'PATCH', `/api/v1/patches/${mine}`, { token: admin, json: { state: 'accepted', note: 'gut' } });
    assert.equal(r.body.patch.state, 'accepted');
    assert.equal(r.body.patch.note, 'gut');
    r = await api(base, 'GET', '/api/v1/patches/applied');
    assert.deepEqual(r.body.patches, []);
    const map = '2026-11-12T10:00:00Z';
    assert.equal((await api(base, 'GET', `/api/v1/patches/${mine}/report?map=${encodeURIComponent(map)}`, { token: admin })).status, 404);
    assert.equal((await api(base, 'PUT', `/api/v1/patches/${mine}/report?map=${encodeURIComponent(map)}`, { token: user, body: 'x' })).status, 403);
    assert.equal((await api(base, 'PUT', `/api/v1/patches/${mine}/report`, { token: admin, body: 'x' })).status, 400);
    r = await api(base, 'PUT', `/api/v1/patches/${mine}/report?map=${encodeURIComponent(map)}`, { token: admin, body: `${mine} "x": 3 operations, 3 applied\n` });
    assert.equal(r.status, 200);
    // (its uploader reads it too)
    r = await api(base, 'GET', `/api/v1/patches/${mine}/report?map=${encodeURIComponent(map)}`, { token: user });
    assert.equal(r.status, 200);
    assert.match(r.body.report, /3 applied/);
    assert.equal(r.body.map, map);
    assert.equal((await api(base, 'GET', `/api/v1/patches/${mine}/report`, { token: admin })).body.map, map);
    await api(base, 'PATCH', `/api/v1/patches/${mine}`, { token: admin, json: { state: 'applied' } });
    r = await api(base, 'GET', '/api/v1/patches/applied?region=kassel');
    assert.equal(r.status, 200);
    assert.equal(r.body.patches.length, 1);
    assert.deepEqual(Object.keys(r.body.patches[0]).sort(), ['author', 'id', 'region', 'revision', 'title', 'updated']);
    assert.equal(r.body.patches[0].id, mine);
    assert.equal((await api(base, 'GET', '/api/v1/patches/applied?region=bremen')).body.patches.length, 0);
  });

  test('what is refused', async () => {
    const id = newId();
    const good = doc(id);
    const check = async (status: number, error: string, d: Record<string, unknown>, opts: Parameters<typeof send>[1] = {}) => {
      const r = await send(d, opts);
      assert.equal(r.status, status, `${error}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error, error);
    };
    let r = await api(base, 'POST', '/api/v1/patches', { json: good });
    assert.equal(r.body.error, 'bad_upload');
    r = await api(base, 'POST', '/api/v1/patches', { body: form({ id, licence: 'CC0-1.0' }, null) });
    assert.equal(r.body.error, 'bad_upload');
    r = await api(base, 'POST', '/api/v1/patches', { body: form(null, Buffer.from('{}')) });
    assert.equal(r.body.error, 'bad_upload');
    r = await api(base, 'POST', '/api/v1/patches', { body: form('{nope', Buffer.from('{}')) });
    assert.equal(r.body.error, 'bad_meta');
    await check(400, 'bad_meta', good, { meta: { id: 'short' } });
    await check(400, 'bad_meta', good, { meta: { sha256: 'abc' } });
    await check(422, 'licence_required', good, { meta: { licence: '' } });
    await check(422, 'licence_required', good, { meta: { licence: 'CC-BY-NC-4.0' } });
    await check(422, 'not_as_declared', good, { meta: { bytes: 5 } });
    await check(422, 'not_as_declared', good, { meta: { sha256: '0'.repeat(64) } });
    await check(422, 'not_as_declared', good, { meta: { ops: 7 } });
    await check(422, 'not_as_declared', good, { meta: { id: newId() } });
    await check(422, 'bad_patch', good, { file: Buffer.from('not a patch at all') });
    await check(422, 'bad_patch', good, { file: Buffer.from(JSON.stringify([1, 2])) });
    await check(422, 'bad_patch', doc(id, { fspatch: undefined }));
    await check(422, 'unsupported_format', doc(id, { fspatch: 2 }));
    await check(422, 'bad_patch', doc(id, { ops: [] }), { meta: { ops: 0 } });
    await check(422, 'bad_patch', doc(id, { ops: [{ t: {} }] }), { meta: { ops: 1 } });
    await check(422, 'bad_patch', doc(id, { ops: [{ op: 'set', v: 'x' }] }), { meta: { ops: 1 } });
    await check(422, 'asset_without_licence', doc(id, { assets: [{ id: 'a1', kind: 'texture', in: 'url:https://example.org/a.jpg' }] }));
    await check(422, 'bad_patch', doc(id, { assets: [{ id: 'a1', kind: 'texture', in: 'asset:a1', licence: { spdx: 'CC0-1.0' } }] }));
    const brokenGzip = gzipSync(Buffer.from(JSON.stringify(good))).subarray(0, 40);
    await check(422, 'bad_patch', good, { file: brokenGzip });
    const cut = container(good, Buffer.alloc(16)).subarray(0, 60);
    await check(422, 'bad_patch', good, { file: cut });
    // too large for the server
    const fat = doc(id, { title: 'x', more: 'y'.repeat(210_000) });
    r = await send(fat);
    assert.equal(r.status, 413);
    // nothing of all that was kept
    assert.equal((await api(base, 'GET', `/api/v1/patches/${id}`, { token: admin })).status, 404);
  });

  test('a gzipped patch and a container with an asset are kept as they came', async () => {
    const a = newId();
    const da = doc(a);
    const gz = gzipSync(Buffer.from(JSON.stringify(da)));
    let r = await send(da, { token: other, file: gz });
    assert.equal(r.status, 201);
    r = await api(base, 'GET', `/api/v1/patches/${a}/file`, { token: admin });
    assert.ok(Buffer.from(r.body).equals(gz));
    const b = newId();
    const db_ = doc(b, { assets: [{ id: 'a1', kind: 'texture', name: 'brick', mime: 'image/jpeg', in: 'asset:a1', licence: { spdx: 'CC0-1.0', author: 'Poly Haven' } }] });
    const bin = container(db_, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    r = await send(db_, { token: other, file: bin });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.patch.file, b + '.fspatch');
    r = await api(base, 'GET', `/api/v1/patches/${b}/file`, { token: admin });
    assert.equal(r.headers.get('content-type'), 'application/octet-stream');
    assert.ok(Buffer.from(r.body).equals(bin));
  });

  test('the admin deletes; the store has a ceiling; so many per hour', async () => {
    let r = await api(base, 'DELETE', `/api/v1/patches/${guest}`, { token: user });
    assert.equal(r.status, 404);
    const before_ = readdirSync(join(srv.dataDir, 'patches')).length;
    r = await api(base, 'DELETE', `/api/v1/patches/${guest}`, { token: admin });
    assert.equal(r.status, 200);
    assert.equal(readdirSync(join(srv.dataDir, 'patches')).length, before_ - 1);
    assert.equal((await api(base, 'GET', `/api/v1/patches/${guest}`, { token: admin })).status, 404);
    assert.ok(existsSync(join(srv.dataDir, 'patches')));
    // the store is full: 150 kB are kept, 190 kB more do not fit into 300 kB
    const big = (id: string, n: number) => doc(id, { more: 'y'.repeat(n) });
    r = await send(big(newId(), 150_000), { token: admin });
    assert.equal(r.status, 201);
    r = await send(big(newId(), 190_000), { token: admin });
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'patches_full');
    // an address without a token: 40 an hour (those refused above count too)
    let limited = 0;
    for (let i = 0; i < 60 && !limited; i++) {
      r = await send(doc(newId()));
      if (r.status === 429) limited = i;
    }
    assert.ok(limited > 0, 'the limit per hour is reached');
    assert.equal(r.body.error, 'rate_limited');
    // … and one sent again is still answered
    r = await send(doc(mine), { token: user });
    assert.ok(r.status === 200 || r.status === 409);
  });
});
