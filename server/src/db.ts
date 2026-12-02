// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The database (node:sqlite, one file `fahrsim.db` in the data directory) and
 * every query the server and the CLI make.
 *
 * Tables:
 * - `accounts`: id, name, admin flag, disabled flag, creation time;
 * - `tokens`: access tokens, stored only as a keyed hash (see tokens.ts),
 *   with the first six characters kept in clear to name a token;
 * - `settings`: what the admin changes at run time (registration, motd,
 *   origins), as JSON values;
 * - `images`: the metadata of uploaded photos and panoramas (the bytes are
 *   files under `images/`);
 * - `progress`: the player's opaque documents, one per account and kind,
 *   with a revision number for conflict detection;
 * - `sessions`: multiplayer sessions (who is connected lives only in the
 *   running server; the table lets the CLI list and end sessions);
 * - `map_reports`: places where a player found the map wrong (a spot, a
 *   category, a short note), for the developer to fix the map there;
 * - `patches`: patches of the game's world editor (their bytes are files in
 *   `patches/` of the data directory), and `patch_reports`: what the applier
 *   said of a patch on one build of a map.
 *
 * The database runs in WAL mode, so the CLI may use it while the server runs.
 */

import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

export type Db = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  admin INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY,
  account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  prefix TEXT NOT NULL,
  created TEXT NOT NULL,
  last_used TEXT
);
CREATE INDEX IF NOT EXISTS tokens_account ON tokens(account);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS images (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  heading REAL,
  pitch REAL,
  taken TEXT,
  title TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL,
  mime TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  thumb_mime TEXT,
  created TEXT NOT NULL,
  updated TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS images_pos ON images(lon, lat);
CREATE INDEX IF NOT EXISTS images_owner ON images(owner);
CREATE TABLE IF NOT EXISTS progress (
  account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  rev INTEGER NOT NULL,
  data TEXT NOT NULL,
  updated TEXT NOT NULL,
  PRIMARY KEY (account, kind)
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  world TEXT NOT NULL,
  public INTEGER NOT NULL,
  guests INTEGER NOT NULL,
  keep INTEGER NOT NULL,
  max_players INTEGER NOT NULL,
  players INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL,
  ended TEXT
);
CREATE TABLE IF NOT EXISTS map_reports (
  id TEXT PRIMARY KEY,
  client_id TEXT,
  account TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  x REAL,
  y REAL,
  z REAL,
  region TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '',
  reported TEXT,
  created TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS map_reports_client ON map_reports(client_id);
CREATE INDEX IF NOT EXISTS map_reports_created ON map_reports(created);
CREATE TABLE IF NOT EXISTS patches (
  id TEXT PRIMARY KEY,
  file TEXT NOT NULL,
  account TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  game TEXT NOT NULL DEFAULT '',
  licence TEXT NOT NULL DEFAULT '',
  ops INTEGER NOT NULL DEFAULT 0,
  min_x REAL,
  min_z REAL,
  max_x REAL,
  max_z REAL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  container INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'new',
  note TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  updated TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS patches_updated ON patches(updated);
CREATE INDEX IF NOT EXISTS patches_account ON patches(account);
CREATE TABLE IF NOT EXISTS patch_reports (
  patch TEXT NOT NULL REFERENCES patches(id) ON DELETE CASCADE,
  map TEXT NOT NULL,
  report TEXT NOT NULL,
  created TEXT NOT NULL,
  PRIMARY KEY (patch, map)
);
`;

export function openDb(dataDir: string): Db {
  const db = new DatabaseSync(join(dataDir, 'fahrsim.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

export const now = (): string => new Date().toISOString();

// ---------------------------------------------------------------- accounts

export interface AccountRow {
  id: string;
  name: string;
  admin: number;
  disabled: number;
  created: string;
}

export interface Account {
  id: string;
  name: string;
  admin: boolean;
  disabled: boolean;
  created: string;
}

export const toAccount = (r: AccountRow): Account => ({
  id: r.id, name: r.name, admin: !!r.admin, disabled: !!r.disabled, created: r.created,
});

export function insertAccount(db: Db, a: { id: string; name: string; admin: boolean }): Account {
  const created = now();
  db.prepare('INSERT INTO accounts (id, name, admin, disabled, created) VALUES (?, ?, ?, 0, ?)')
    .run(a.id, a.name, a.admin ? 1 : 0, created);
  return { id: a.id, name: a.name, admin: a.admin, disabled: false, created };
}

export function getAccount(db: Db, id: string): Account | null {
  const r = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as AccountRow | undefined;
  return r ? toAccount(r) : null;
}

/** Finds an account by id, or else by exact name (CLI convenience); null when none or the name is ambiguous. */
export function findAccount(db: Db, idOrName: string): Account | null {
  const byId = getAccount(db, idOrName);
  if (byId) return byId;
  const rows = db.prepare('SELECT * FROM accounts WHERE name = ?').all(idOrName) as unknown as AccountRow[];
  return rows.length === 1 ? toAccount(rows[0]) : null;
}

export function listAccounts(db: Db): (Account & { tokens: number })[] {
  const rows = db.prepare(
    'SELECT a.*, (SELECT COUNT(*) FROM tokens t WHERE t.account = a.id) AS tokens FROM accounts a ORDER BY created',
  ).all() as unknown as (AccountRow & { tokens: number })[];
  return rows.map((r) => ({ ...toAccount(r), tokens: r.tokens }));
}

export function updateAccount(db: Db, id: string, p: { name?: string; admin?: boolean; disabled?: boolean }): Account | null {
  const a = getAccount(db, id);
  if (!a) return null;
  const name = p.name ?? a.name;
  const admin = p.admin ?? a.admin;
  const disabled = p.disabled ?? a.disabled;
  db.prepare('UPDATE accounts SET name = ?, admin = ?, disabled = ? WHERE id = ?')
    .run(name, admin ? 1 : 0, disabled ? 1 : 0, id);
  return { ...a, name, admin, disabled };
}

export function countAdmins(db: Db): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE admin = 1 AND disabled = 0').get() as { n: number }).n;
}

/** Deletes an account with its tokens, progress and image rows; returns the ids of its images (files to remove). */
export function deleteAccount(db: Db, id: string): string[] | null {
  if (!getAccount(db, id)) return null;
  const images = (db.prepare('SELECT id FROM images WHERE owner = ?').all(id) as unknown as { id: string }[]).map((r) => r.id);
  db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  return images;
}

// ---------------------------------------------------------------- tokens

export interface TokenInfo {
  prefix: string;
  created: string;
  lastUsed: string | null;
}

export function insertToken(db: Db, account: string, hash: string, prefix: string): boolean {
  try {
    db.prepare('INSERT INTO tokens (hash, account, prefix, created) VALUES (?, ?, ?, ?)').run(hash, account, prefix, now());
    return true;
  } catch {
    return false; // the same token exists already
  }
}

export function tokenRow(db: Db, hash: string): { hash: string; account: string; last_used: string | null } | undefined {
  return db.prepare('SELECT hash, account, last_used FROM tokens WHERE hash = ?').get(hash) as
    { hash: string; account: string; last_used: string | null } | undefined;
}

export function touchToken(db: Db, hash: string): void {
  db.prepare('UPDATE tokens SET last_used = ? WHERE hash = ?').run(now(), hash);
}

export function listTokens(db: Db, account: string): TokenInfo[] {
  const rows = db.prepare('SELECT prefix, created, last_used FROM tokens WHERE account = ? ORDER BY created')
    .all(account) as unknown as { prefix: string; created: string; last_used: string | null }[];
  return rows.map((r) => ({ prefix: r.prefix, created: r.created, lastUsed: r.last_used }));
}

/** Revokes every token of `account` starting with `prefix`; returns how many. */
export function revokeTokens(db: Db, account: string, prefix: string): number {
  return Number(db.prepare('DELETE FROM tokens WHERE account = ? AND prefix = ?').run(account, prefix).changes);
}

export function countTokens(db: Db, account: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM tokens WHERE account = ?').get(account) as { n: number }).n;
}

// ---------------------------------------------------------------- settings

export interface Settings {
  registration: boolean;
  motd: string;
  origins: string[];
}

export function getSettings(db: Db, defaults: Settings): Settings {
  const rows = db.prepare('SELECT key, value FROM settings').all() as unknown as { key: string; value: string }[];
  const s: Settings = { ...defaults, origins: [...defaults.origins] };
  for (const r of rows) {
    try {
      const v = JSON.parse(r.value);
      if (r.key === 'registration' && typeof v === 'boolean') s.registration = v;
      if (r.key === 'motd' && typeof v === 'string') s.motd = v;
      if (r.key === 'origins' && Array.isArray(v) && v.every((o) => typeof o === 'string')) s.origins = v;
    } catch { /* a broken value falls back to the default */ }
  }
  return s;
}

export function putSettings(db: Db, p: Partial<Settings>): void {
  const st = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(p)) if (v !== undefined) st.run(k, JSON.stringify(v));
}

// ---------------------------------------------------------------- images

export interface ImageRow {
  id: string;
  owner: string;
  kind: string;
  lat: number;
  lon: number;
  heading: number | null;
  pitch: number | null;
  taken: string | null;
  title: string;
  visibility: string;
  mime: string;
  width: number;
  height: number;
  bytes: number;
  thumb_mime: string | null;
  created: string;
  updated: string;
}

export function insertImage(db: Db, r: ImageRow): void {
  db.prepare(`INSERT INTO images (id, owner, kind, lat, lon, heading, pitch, taken, title, visibility, mime, width,
    height, bytes, thumb_mime, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(r.id, r.owner, r.kind, r.lat, r.lon, r.heading, r.pitch, r.taken, r.title, r.visibility, r.mime, r.width,
      r.height, r.bytes, r.thumb_mime, r.created, r.updated);
}

export function getImage(db: Db, id: string): ImageRow | null {
  return (db.prepare('SELECT * FROM images WHERE id = ?').get(id) as ImageRow | undefined) ?? null;
}

export function updateImage(db: Db, id: string, p: Partial<Pick<ImageRow, 'lat' | 'lon' | 'heading' | 'pitch' | 'taken' | 'title' | 'visibility'>>): void {
  const keys = Object.keys(p).filter((k) => (p as Record<string, unknown>)[k] !== undefined);
  if (!keys.length) return;
  const sql = `UPDATE images SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated = ? WHERE id = ?`;
  db.prepare(sql).run(...keys.map((k) => (p as Record<string, string | number | null>)[k]), now(), id);
}

export function deleteImageRow(db: Db, id: string): void {
  db.prepare('DELETE FROM images WHERE id = ?').run(id);
}

export interface ImageQuery {
  bbox?: [number, number, number, number];
  kind?: string;
  /** The caller (their private images are included); null for anonymous. */
  viewer: string | null;
  /** Only the viewer's own. */
  mine?: boolean;
  /** Admins see everything. */
  all?: boolean;
  owner?: string;
  limit: number;
}

export function queryImages(db: Db, q: ImageQuery): ImageRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.bbox) {
    const [minLon, minLat, maxLon, maxLat] = q.bbox;
    where.push('lat BETWEEN ? AND ?');
    args.push(minLat, maxLat);
    if (minLon <= maxLon) {
      where.push('lon BETWEEN ? AND ?');
      args.push(minLon, maxLon);
    } else { // across the antimeridian
      where.push('(lon >= ? OR lon <= ?)');
      args.push(minLon, maxLon);
    }
  }
  if (q.kind) { where.push('kind = ?'); args.push(q.kind); }
  if (q.owner) { where.push('owner = ?'); args.push(q.owner); }
  if (q.mine) {
    where.push('owner = ?');
    args.push(q.viewer ?? '');
  } else if (!q.all) {
    if (q.viewer) { where.push("(visibility = 'public' OR owner = ?)"); args.push(q.viewer); }
    else where.push("visibility = 'public'");
  }
  const sql = `SELECT * FROM images ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created DESC LIMIT ?`;
  args.push(q.limit);
  return db.prepare(sql).all(...args) as unknown as ImageRow[];
}

// ---------------------------------------------------------------- progress

export interface ProgressRow {
  kind: string;
  rev: number;
  data: string;
  updated: string;
}

export function listProgress(db: Db, account: string): { kind: string; rev: number; updated: string }[] {
  return db.prepare('SELECT kind, rev, updated FROM progress WHERE account = ? ORDER BY kind').all(account) as
    unknown as { kind: string; rev: number; updated: string }[];
}

export function getProgress(db: Db, account: string, kind: string): ProgressRow | null {
  return (db.prepare('SELECT kind, rev, data, updated FROM progress WHERE account = ? AND kind = ?').get(account, kind) as
    ProgressRow | undefined) ?? null;
}

/** Writes `data` as revision rev+1 if the stored revision is still `rev` (0 = none yet); false on a conflict. */
export function putProgress(db: Db, account: string, kind: string, rev: number, data: string): boolean {
  if (rev === 0) {
    const r = db.prepare('INSERT OR IGNORE INTO progress (account, kind, rev, data, updated) VALUES (?, ?, 1, ?, ?)')
      .run(account, kind, data, now());
    return Number(r.changes) === 1;
  }
  const r = db.prepare('UPDATE progress SET rev = rev + 1, data = ?, updated = ? WHERE account = ? AND kind = ? AND rev = ?')
    .run(data, now(), account, kind, rev);
  return Number(r.changes) === 1;
}

export function countProgressKinds(db: Db, account: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM progress WHERE account = ?').get(account) as { n: number }).n;
}

export function deleteProgress(db: Db, account: string, kind: string): boolean {
  return Number(db.prepare('DELETE FROM progress WHERE account = ? AND kind = ?').run(account, kind).changes) === 1;
}

// ---------------------------------------------------------------- sessions

export interface SessionRow {
  id: string;
  code: string;
  owner: string;
  title: string;
  world: string;
  public: number;
  guests: number;
  keep: number;
  max_players: number;
  players: number;
  created: string;
  ended: string | null;
}

export function insertSession(db: Db, r: Omit<SessionRow, 'players' | 'ended'>): void {
  db.prepare(`INSERT INTO sessions (id, code, owner, title, world, public, guests, keep, max_players, players, created)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`)
    .run(r.id, r.code, r.owner, r.title, r.world, r.public, r.guests, r.keep, r.max_players, r.created);
}

export function liveSessions(db: Db): SessionRow[] {
  return db.prepare('SELECT * FROM sessions WHERE ended IS NULL ORDER BY created').all() as unknown as SessionRow[];
}

export function sessionByCode(db: Db, code: string): SessionRow | null {
  return (db.prepare('SELECT * FROM sessions WHERE code = ? AND ended IS NULL').get(code) as SessionRow | undefined) ?? null;
}

export function setSessionPlayers(db: Db, id: string, players: number): void {
  db.prepare('UPDATE sessions SET players = ? WHERE id = ?').run(players, id);
}

export function endSession(db: Db, idOrCode: string): boolean {
  const r = db.prepare('UPDATE sessions SET ended = ? WHERE (id = ? OR code = ?) AND ended IS NULL').run(now(), idOrCode, idOrCode);
  return Number(r.changes) > 0;
}

/** Removes ended sessions older than a day (the table is only a list of what runs). */
export function pruneSessions(db: Db): void {
  db.prepare('DELETE FROM sessions WHERE ended IS NOT NULL AND ended < ?').run(new Date(Date.now() - 86400_000).toISOString());
}

// ---------------------------------------------------------------- map reports

export interface MapReportRow {
  id: string;
  client_id: string | null;
  account: string | null;
  lat: number;
  lon: number;
  x: number | null;
  y: number | null;
  z: number | null;
  region: string;
  category: string;
  note: string;
  version: string;
  reported: string | null;
  created: string;
  done: number;
}

export function insertMapReport(db: Db, r: MapReportRow): void {
  db.prepare(`INSERT INTO map_reports (id, client_id, account, lat, lon, x, y, z, region, category, note, version, reported, created, done)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(r.id, r.client_id, r.account, r.lat, r.lon, r.x, r.y, r.z, r.region, r.category, r.note, r.version, r.reported, r.created, r.done);
}

export function getMapReport(db: Db, id: string): MapReportRow | null {
  return (db.prepare('SELECT * FROM map_reports WHERE id = ?').get(id) as MapReportRow | undefined) ?? null;
}

export function mapReportByClient(db: Db, clientId: string): MapReportRow | null {
  return (db.prepare('SELECT * FROM map_reports WHERE client_id = ?').get(clientId) as MapReportRow | undefined) ?? null;
}

export function countMapReports(db: Db): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM map_reports').get() as { n: number }).n;
}

export interface MapReportQuery {
  region?: string;
  category?: string;
  /** true: only those marked done, false: only those still open, undefined: all */
  done?: boolean;
  limit: number;
}

/** Newest first. */
export function queryMapReports(db: Db, q: MapReportQuery): MapReportRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.region !== undefined) { where.push('region = ?'); args.push(q.region); }
  if (q.category !== undefined) { where.push('category = ?'); args.push(q.category); }
  if (q.done !== undefined) { where.push('done = ?'); args.push(q.done ? 1 : 0); }
  const sql = `SELECT * FROM map_reports ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created DESC, id LIMIT ?`;
  return db.prepare(sql).all(...args, q.limit) as unknown as MapReportRow[];
}

export function setMapReportDone(db: Db, id: string, done: boolean): boolean {
  return db.prepare('UPDATE map_reports SET done = ? WHERE id = ?').run(done ? 1 : 0, id).changes > 0;
}

export function deleteMapReport(db: Db, id: string): boolean {
  return db.prepare('DELETE FROM map_reports WHERE id = ?').run(id).changes > 0;
}

// ---------------------------------------------------------------- patches (the world editor's)

export interface PatchRow {
  /** the patch's own id (the document's `id`) */
  id: string;
  /** the name of its file in `patches/` of the data directory (not the id: ids differ by case only, file systems may not) */
  file: string;
  account: string | null;
  title: string;
  author: string;
  region: string;
  game: string;
  licence: string;
  ops: number;
  min_x: number | null;
  min_z: number | null;
  max_x: number | null;
  max_z: number | null;
  bytes: number;
  sha256: string;
  /** 1: the FSB1 container (binary sections), 0: JSON text */
  container: number;
  /** counts up with every new revision its uploader sends */
  rev: number;
  /** 'new' | 'accepted' | 'rejected' | 'applied' */
  state: string;
  note: string;
  created: string;
  updated: string;
}

export function insertPatch(db: Db, r: PatchRow): void {
  db.prepare(`INSERT INTO patches (id, file, account, title, author, region, game, licence, ops, min_x, min_z, max_x, max_z, bytes, sha256,
      container, rev, state, note, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(r.id, r.file, r.account, r.title, r.author, r.region, r.game, r.licence, r.ops, r.min_x, r.min_z, r.max_x, r.max_z, r.bytes,
      r.sha256, r.container, r.rev, r.state, r.note, r.created, r.updated);
}

/** A new revision: everything the upload says anew; its review begins again. */
export function revisePatch(db: Db, r: PatchRow): void {
  db.prepare(`UPDATE patches SET title = ?, author = ?, region = ?, game = ?, licence = ?, ops = ?, min_x = ?, min_z = ?, max_x = ?,
      max_z = ?, bytes = ?, sha256 = ?, container = ?, rev = ?, state = 'new', updated = ? WHERE id = ?`)
    .run(r.title, r.author, r.region, r.game, r.licence, r.ops, r.min_x, r.min_z, r.max_x, r.max_z, r.bytes, r.sha256, r.container,
      r.rev, r.updated, r.id);
  db.prepare('DELETE FROM patch_reports WHERE patch = ?').run(r.id);
}

export function getPatch(db: Db, id: string): PatchRow | null {
  return (db.prepare('SELECT * FROM patches WHERE id = ?').get(id) as PatchRow | undefined) ?? null;
}

export function countPatches(db: Db): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM patches').get() as { n: number }).n;
}

/** The bytes all kept patches have together. */
export function patchStoreBytes(db: Db): number {
  return (db.prepare('SELECT COALESCE(SUM(bytes), 0) AS n FROM patches').get() as { n: number }).n;
}

export interface PatchQuery {
  region?: string;
  state?: string;
  account?: string;
  /** only patches whose box meets this one: [minX, minZ, maxX, maxZ] */
  bbox?: [number, number, number, number];
  limit: number;
}

/** Newest first (by the last revision). */
export function queryPatches(db: Db, q: PatchQuery): PatchRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.region !== undefined) { where.push('region = ?'); args.push(q.region); }
  if (q.state !== undefined) { where.push('state = ?'); args.push(q.state); }
  if (q.account !== undefined) { where.push('account = ?'); args.push(q.account); }
  if (q.bbox) { where.push('max_x >= ? AND max_z >= ? AND min_x <= ? AND min_z <= ?'); args.push(...q.bbox); }
  const sql = `SELECT * FROM patches ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated DESC, id LIMIT ?`;
  return db.prepare(sql).all(...args, q.limit) as unknown as PatchRow[];
}

export function setPatchState(db: Db, id: string, state: string | undefined, note: string | undefined): boolean {
  const r = getPatch(db, id);
  if (!r) return false;
  db.prepare('UPDATE patches SET state = ?, note = ? WHERE id = ?').run(state ?? r.state, note ?? r.note, id);
  return true;
}

export function deletePatchRow(db: Db, id: string): boolean {
  db.prepare('DELETE FROM patch_reports WHERE patch = ?').run(id);
  return db.prepare('DELETE FROM patches WHERE id = ?').run(id).changes > 0;
}

export function putPatchReport(db: Db, patch: string, map: string, report: string): void {
  db.prepare(`INSERT INTO patch_reports (patch, map, report, created) VALUES (?, ?, ?, ?)
    ON CONFLICT(patch, map) DO UPDATE SET report = excluded.report, created = excluded.created`).run(patch, map, report, now());
}

/** The report for one build of a map; without `map`: the newest one. */
export function getPatchReport(db: Db, patch: string, map?: string): { map: string; report: string; created: string } | null {
  const row = map === undefined
    ? db.prepare('SELECT map, report, created FROM patch_reports WHERE patch = ? ORDER BY created DESC LIMIT 1').get(patch)
    : db.prepare('SELECT map, report, created FROM patch_reports WHERE patch = ? AND map = ?').get(patch, map);
  return (row as { map: string; report: string; created: string } | undefined) ?? null;
}
