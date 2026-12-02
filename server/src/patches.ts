// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Patches of the game's world editor (Fahrsim 2, docs/EDITOR.md of the C++
 * port, sections 3.1 and 3.7): a player's changes to the map as one file –
 * the document as JSON text (`*.fspatch.json`) or in the game's container
 * (`*.fspatch`: "FSB1" | u32 length | the same JSON | binary sections),
 * either of them possibly gzipped.
 *
 * The server keeps the file exactly as it came (nothing is stripped or
 * rewritten – the admin's tools read the same bytes the player saved) and
 * checks only what it must: that it is a patch of a format it knows, that it
 * is the patch the upload says it is (id, size, hash, number of operations),
 * that it is within the limits, and that everything it brings along (assets)
 * names a licence.  What a patch does to a map is the game's business:
 * `patchtool check` of the port prints that, and its report can be stored
 * here beside the patch.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { type Db, type PatchRow, getAccount, getPatch, insertPatch, now, revisePatch } from './db.ts';
import { ApiError, bad } from './http.ts';
import { newId } from './tokens.ts';

/** The format this server reads (a document of a higher one is refused). */
export const PATCH_FORMAT = 1;
/** The most operations a patch may have (info.limits.patchOps; the game's patch::MAX_OPS). */
export const PATCH_OPS = 50_000;
/** A patch's id: the game makes it ("p-" and 16 letters and digits). */
export const PATCH_ID_RE = /^[A-Za-z0-9_-]{8,40}$/;
export const PATCH_STATES = ['new', 'accepted', 'rejected', 'applied'] as const;
export type PatchState = (typeof PATCH_STATES)[number];
/** Longest title, author, note of the admin (characters). */
export const PATCH_TITLE = 120;
export const PATCH_NOTE = 1000;
/** Longest report of the applier kept beside a patch (bytes of text). */
export const PATCH_REPORT_BYTES = 512 * 1024;
/** A map's build as a report names it (meta.generated: an ISO time). */
export const PATCH_MAP_RE = /^[A-Za-z0-9_.:+-]{1,64}$/;

export const patchesDir = (dataDir: string): string => join(dataDir, 'patches');

function patchPath(dataDir: string, file: string): string {
  if (!/^[a-z0-9]{8,32}$/.test(file)) throw new Error('bad patch file name');
  return join(patchesDir(dataDir), `${file}.fspatch`);
}

const unprocessable = (code: string, message: string): ApiError => new ApiError(422, code, message);

/** Text: control characters become spaces, trimmed; too long is refused. */
function cleanText(v: unknown, field: string, max: number): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw bad(`${field} must be a string`, 'bad_meta');
  const t = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (t.length > max) throw bad(`${field} may have at most ${max} characters`, 'bad_meta');
  return t;
}

/** What the upload says of its patch (the part `meta`). */
export interface PatchMetaIn {
  id: string;
  title: string;
  region: string;
  game: string;
  licence: string;
  /** how many operations it has, its size and its SHA-256 (hex) – each checked against the file when given */
  ops: number | null;
  bytes: number | null;
  sha256: string | null;
}

export function parsePatchMeta(v: unknown): PatchMetaIn {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('meta must be a JSON object', 'bad_meta');
  const m = v as Record<string, unknown>;
  if (typeof m.id !== 'string' || !PATCH_ID_RE.test(m.id)) throw bad('id must be 8–40 of A-Za-z0-9_-', 'bad_meta');
  const count = (k: string): number | null => {
    const x = m[k];
    if (x === undefined || x === null) return null;
    if (typeof x !== 'number' || !Number.isInteger(x) || x < 0) throw bad(`${k} must be a whole number`, 'bad_meta');
    return x;
  };
  let sha256: string | null = null;
  if (m.sha256 !== undefined && m.sha256 !== null) {
    if (typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(m.sha256)) throw bad('sha256 must be 64 hex digits', 'bad_meta');
    sha256 = m.sha256.toLowerCase();
  }
  return {
    id: m.id,
    title: cleanText(m.title, 'title', PATCH_TITLE),
    region: cleanText(m.region, 'region', 64),
    game: cleanText(m.game, 'game', 32),
    licence: cleanText(m.licence, 'licence', 40),
    ops: count('ops'),
    bytes: count('bytes'),
    sha256,
  };
}

/** What the server reads out of a patch file. */
export interface PatchFacts {
  id: string;
  title: string;
  author: string;
  game: string;
  licence: string;
  ops: number;
  box: [number, number, number, number] | null;
  container: boolean;
}

/** gunzip with a ceiling: a small file must not unfold into gigabytes. */
function unzip(file: Buffer, limit: number): Buffer {
  try {
    return gunzipSync(file, { maxOutputLength: limit });
  } catch {
    throw unprocessable('bad_patch', 'a gzipped patch that cannot be unpacked (broken, or larger than the limit when unpacked)');
  }
}

/**
 * Reads a patch file far enough to know what it is; throws 422 for anything that is no patch
 * this server keeps.  `limit`: the most bytes it may have unpacked.
 */
export function inspectPatch(file: Buffer, limit: number): PatchFacts {
  let plain = file;
  if (plain.length >= 2 && plain[0] === 0x1f && plain[1] === 0x8b) plain = unzip(plain, limit);
  let text: string;
  let container = false;
  let payload = 0;
  if (plain.length >= 8 && plain.toString('latin1', 0, 4) === 'FSB1') {
    container = true;
    const n = plain.readUInt32LE(4);
    if (n < 2 || 8 + n > plain.length) throw unprocessable('bad_patch', 'a container whose header does not fit the file');
    text = plain.toString('utf8', 8, 8 + n);
    payload = plain.length - 8 - n;
  } else {
    text = plain.toString('utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw unprocessable('bad_patch', 'the file is neither a patch as JSON nor a patch container');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw unprocessable('bad_patch', 'a patch is a JSON object');
  const d = doc as Record<string, unknown>;
  if (typeof d.fspatch !== 'number' || !Number.isInteger(d.fspatch) || d.fspatch < 1) throw unprocessable('bad_patch', 'not a patch (no "fspatch")');
  if (d.fspatch > PATCH_FORMAT) throw unprocessable('unsupported_format', `a patch of format ${d.fspatch}; this server reads up to ${PATCH_FORMAT}`);
  if (typeof d.id !== 'string' || !PATCH_ID_RE.test(d.id)) throw unprocessable('bad_patch', 'a patch without a usable id');
  if (!Array.isArray(d.ops)) throw unprocessable('bad_patch', 'a patch without "ops"');
  if (d.ops.length === 0) throw unprocessable('bad_patch', 'a patch that changes nothing');
  if (d.ops.length > PATCH_OPS) throw unprocessable('too_many_ops', `a patch may have at most ${PATCH_OPS} operations`);
  for (const o of d.ops) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw unprocessable('bad_patch', 'an operation that is none');
    const op = o as Record<string, unknown>;
    if (typeof op.op !== 'string' || !/^[a-z]{2,16}$/.test(op.op)) throw unprocessable('bad_patch', 'an operation without a verb');
    for (const k of ['t', 'v', 'was', 'rule'] as const) {
      if (op[k] !== undefined && op[k] !== null && (typeof op[k] !== 'object' || Array.isArray(op[k]))) {
        throw unprocessable('bad_patch', `an operation whose "${k}" is no object`);
      }
    }
    if (op.p !== undefined && op.p !== null && !(Array.isArray(op.p) && op.p.every((x) => typeof x === 'number' && Number.isFinite(x)))) {
      throw unprocessable('bad_patch', 'an operation whose points are not numbers');
    }
  }
  const str = (k: string, max: number): string => {
    const x = d[k];
    if (x === undefined || x === null) return '';
    if (typeof x !== 'string') throw unprocessable('bad_patch', `"${k}" must be a string`);
    return x.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  };
  // everything brought along names its licence – the map must stay free
  const assets = d.assets === undefined || d.assets === null ? [] : d.assets;
  if (!Array.isArray(assets)) throw unprocessable('bad_patch', '"assets" must be a list');
  const sections = container && d.sections && typeof d.sections === 'object' ? Object.keys(d.sections as object) : [];
  for (const a of assets) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw unprocessable('bad_patch', 'an asset that is none');
    const as = a as Record<string, unknown>;
    if (typeof as.id !== 'string' || !as.id) throw unprocessable('bad_patch', 'an asset without an id');
    const lic = as.licence;
    const spdx = typeof lic === 'string' ? lic : lic && typeof lic === 'object' ? (lic as Record<string, unknown>).spdx : undefined;
    if (typeof spdx !== 'string' || !spdx.trim()) throw unprocessable('asset_without_licence', `the asset "${as.id.slice(0, 60)}" names no licence`);
  }
  if (!container && assets.some((a) => typeof (a as Record<string, unknown>).in === 'string' && ((a as Record<string, unknown>).in as string).startsWith('asset:'))) {
    throw unprocessable('bad_patch', 'a patch as JSON text cannot carry its assets (it needs the container)');
  }
  if (container && payload > 0 && sections.length === 0) throw unprocessable('bad_patch', 'a container with bytes its header does not name');
  let box: [number, number, number, number] | null = null;
  if (Array.isArray(d.box) && d.box.length === 4 && d.box.every((x) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) < 1e8)) {
    const [x0, z0, x1, z1] = d.box as number[];
    box = [Math.min(x0, x1), Math.min(z0, z1), Math.max(x0, x1), Math.max(z0, z1)];
  }
  return { id: d.id, title: str('title', PATCH_TITLE), author: str('author', PATCH_TITLE), game: str('game', 32), licence: str('licence', 40), ops: d.ops.length, box, container };
}

function writeAtomic(path: string, data: Buffer): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode: 0o640 });
  renameSync(tmp, path);
}

export const sha256Hex = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export interface StoreResult {
  row: PatchRow;
  /** 'created' | 'same' (this very file is kept already) | 'revised' (a new revision by its uploader) */
  what: 'created' | 'same' | 'revised';
}

/**
 * What an upload would be, before any limit is counted: the kept row when this very file is here
 * already; 409 when the id belongs to somebody else (a patch sent without an account can be
 * revised by nobody).
 */
export function knownPatch(db: Db, id: string, sha256: string, account: string | null): { same: PatchRow | null; revises: PatchRow | null } {
  const have = getPatch(db, id);
  if (!have) return { same: null, revises: null };
  if (have.sha256 === sha256 && have.account === account) return { same: have, revises: null };
  if (have.account === null || have.account !== account) throw new ApiError(409, 'id_taken', 'another patch has this id');
  return { same: null, revises: have };
}

/** Keeps a checked patch: a new one, or a new revision of `revises`. */
export function storePatch(
  db: Db, dataDir: string, account: string | null, meta: PatchMetaIn, facts: PatchFacts, file: Buffer, sha256: string, revises: PatchRow | null,
): StoreResult {
  mkdirSync(patchesDir(dataDir), { recursive: true });
  const t = now();
  const row: PatchRow = {
    id: facts.id, file: revises ? revises.file : newId(), account, title: meta.title || facts.title, author: facts.author, region: meta.region,
    game: meta.game || facts.game, licence: meta.licence, ops: facts.ops,
    min_x: facts.box ? facts.box[0] : null, min_z: facts.box ? facts.box[1] : null, max_x: facts.box ? facts.box[2] : null, max_z: facts.box ? facts.box[3] : null,
    bytes: file.length, sha256, container: facts.container ? 1 : 0, rev: revises ? revises.rev + 1 : 1, state: 'new', note: revises ? revises.note : '',
    created: revises ? revises.created : t, updated: t,
  };
  writeAtomic(patchPath(dataDir, row.file), file);
  if (revises) {
    revisePatch(db, row);
    return { row, what: 'revised' };
  }
  try {
    insertPatch(db, row);
  } catch (e) {
    rmSync(patchPath(dataDir, row.file), { force: true });
    throw e;
  }
  return { row, what: 'created' };
}

export function readPatchFile(dataDir: string, r: Pick<PatchRow, 'file'>): Buffer | null {
  try {
    return readFileSync(patchPath(dataDir, r.file));
  } catch {
    return null;
  }
}

export function removePatchFile(dataDir: string, r: Pick<PatchRow, 'file'>): void {
  rmSync(patchPath(dataDir, r.file), { force: true });
}

/** The name a downloaded patch gets. */
export const patchFileName = (r: Pick<PatchRow, 'id' | 'container'>): string => `${r.id}${r.container ? '.fspatch' : '.fspatch.json'}`;

export function patchJson(db: Db, r: PatchRow, names?: Map<string, string>) {
  let accountName: string | null = null;
  if (r.account) {
    accountName = names?.get(r.account) ?? null;
    if (accountName === null) {
      accountName = getAccount(db, r.account)?.name ?? '';
      names?.set(r.account, accountName);
    }
  }
  return {
    id: r.id, account: r.account, accountName, title: r.title, author: r.author, region: r.region, game: r.game, licence: r.licence,
    ops: r.ops, box: r.min_x === null ? null : [r.min_x, r.min_z, r.max_x, r.max_z], bytes: r.bytes, sha256: r.sha256,
    file: patchFileName(r), revision: r.rev, state: r.state, note: r.note, created: r.created, updated: r.updated,
  };
}

/** What everybody may know of a patch that is part of the map now (credits; "your copy may go"). */
export const appliedJson = (r: PatchRow) => ({ id: r.id, title: r.title, author: r.author, region: r.region, revision: r.rev, updated: r.updated });
