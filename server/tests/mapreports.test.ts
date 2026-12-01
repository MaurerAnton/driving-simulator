// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Map reports: a player sends a spot where the map is wrong (with or without
 * an account), a retried upload is stored once, the admin lists, marks and
 * deletes them; checks, size and rate limits.
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createAccount } from '../src/services.ts';
import { api, startServer, type TestServer } from './helpers.ts';

let srv: TestServer;
let base: string;
let admin: string;
let user: string;

const report = (over: Record<string, unknown> = {}) => ({
  id: 'r-' + Math.random().toString(36).slice(2, 12), lat: 51.2563, lon: 9.4181, x: 120.5, y: 0.2, z: -340.25,
  region: 'kassel', category: 'speed_limit', note: 'Hier gilt 30, nicht 50', version: '2.1.2', time: '2026-12-01T18:30:00.000Z',
  ...over,
});

before(async () => {
  srv = await startServer({ FAHRSIM_MAP_REPORTS_PER_HOUR: '5' });
  base = srv.base;
  admin = srv.admin;
  user = createAccount(srv.app.db, srv.app.config.pepper, 'Bea').token;
});
after(async () => { await srv.stop(); });

describe('map reports', () => {
  test('info names the capability and the longest note', async () => {
    const r = await api(base, 'GET', '/api/v1/info');
    assert.ok(r.body.capabilities.includes('mapReports'));
    assert.equal(r.body.limits.mapReportNote, 500);
  });

  test('a guest and an account send reports; a retry is stored once', async () => {
    const a = report({ note: '  Straße\u0007 fehlt  ', category: 'road_missing' });
    let r = await api(base, 'POST', '/api/v1/map-reports', { json: a });
    assert.equal(r.status, 201);
    assert.match(r.body.report.id, /^[a-z0-9]{8,32}$/);
    assert.equal(r.body.report.clientId, a.id);
    assert.equal(r.body.report.account, null);
    assert.equal(r.body.report.note, 'Straße  fehlt');
    assert.equal(r.body.report.category, 'road_missing');
    assert.equal(r.body.report.done, false);
    const first = r.body.report.id;
    r = await api(base, 'POST', '/api/v1/map-reports', { json: a });
    assert.equal(r.status, 200);
    assert.equal(r.body.report.id, first);
    // (somebody else with the same id: refused, nothing told of the other)
    r = await api(base, 'POST', '/api/v1/map-reports', { token: user, json: a });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'id_taken');
    r = await api(base, 'POST', '/api/v1/map-reports', { token: user, json: report() });
    assert.equal(r.status, 201);
    assert.equal(r.body.report.accountName, 'Bea');
    assert.equal(r.body.report.time, '2026-12-01T18:30:00.000Z');
  });

  test('bad reports are refused', async () => {
    const bad = async (over: Record<string, unknown>) => {
      const r = await api(base, 'POST', '/api/v1/map-reports', { token: admin, json: report(over) });
      assert.equal(r.status, 400, JSON.stringify(over));
      assert.equal(r.body.error, 'bad_request');
    };
    await bad({ lat: 91 });
    await bad({ lon: undefined });
    await bad({ lat: 'x' });
    await bad({ category: 'weather' });
    await bad({ note: 'x'.repeat(501) });
    await bad({ region: 7 });
    await bad({ id: 'short' });
    await bad({ time: 'yesterday' });
    await bad({ version: 'v'.repeat(33) });
    const big = await api(base, 'POST', '/api/v1/map-reports', { json: { ...report(), pad: 'x'.repeat(5000) } });
    assert.equal(big.status, 413);
  });

  test('only the admin reads, marks and deletes them', async () => {
    let r = await api(base, 'GET', '/api/v1/map-reports');
    assert.equal(r.status, 401);
    r = await api(base, 'GET', '/api/v1/map-reports', { token: user });
    assert.equal(r.status, 403);
    r = await api(base, 'GET', '/api/v1/map-reports', { token: admin });
    assert.equal(r.status, 200);
    assert.equal(r.body.reports.length, 2);
    assert.equal(r.body.total, 2);
    const id = r.body.reports[0].id;
    r = await api(base, 'GET', '/api/v1/map-reports?category=speed_limit&region=kassel', { token: admin });
    assert.equal(r.body.reports.length, 1);
    r = await api(base, 'PATCH', `/api/v1/map-reports/${id}`, { token: admin, json: { done: true } });
    assert.equal(r.body.report.done, true);
    r = await api(base, 'GET', '/api/v1/map-reports?done=0', { token: admin });
    assert.equal(r.body.reports.length, 1);
    assert.notEqual(r.body.reports[0].id, id);
    r = await api(base, 'GET', '/api/v1/map-reports?done=yes', { token: admin });
    assert.equal(r.status, 400);
    r = await api(base, 'DELETE', `/api/v1/map-reports/${id}`, { token: admin });
    assert.equal(r.body.deleted, true);
    r = await api(base, 'GET', `/api/v1/map-reports/${id}`, { token: admin });
    assert.equal(r.status, 404);
  });

  test('a guest may send only so many an hour', async () => {
    // (5 an hour; the guest of the first test has sent one)
    let r;
    for (let i = 0; i < 4; i++) {
      r = await api(base, 'POST', '/api/v1/map-reports', { json: report() });
      assert.equal(r.status, 201);
    }
    r = await api(base, 'POST', '/api/v1/map-reports', { json: report() });
    assert.equal(r.status, 429);
    assert.equal(r.body.error, 'rate_limited');
    assert.equal(r.headers.get('retry-after'), '60');
    // (an account has its own allowance)
    r = await api(base, 'POST', '/api/v1/map-reports', { token: user, json: report() });
    assert.equal(r.status, 201);
  });
});
