'use strict';
// =============================================================================
// store.js — what the extension remembers about OneLake, on disk
// =============================================================================
// OneLake is the slow part of everything this extension does. Measured on a real tenant,
// one Iceberg catalog answer took 5s, 12s and 114s for three small tables. So nothing on
// screen waits for it when there is any answer at all to show: get() returns what is on
// disk at once, and when that answer is older than the TTL it is fetched again behind the
// caller, with a 'changed' event if, and only if, it really changed.
//
// In the extension the entries live in the account's SQLite file (`backend`, catalogfile.js). With no
// backend, as the tests drive it, each is a JSON file in `dir`, written to a temp name and renamed
// into place. Either way it is per account (the caller picks it), so one identity is never served
// another's listings. A Files/ object's bytes are files in `dir` whichever it is (blobs, below).
//
// No `vscode` import: the store is driven from tests with a temp directory and a clock.
// =============================================================================

const fs = require('node:fs/promises');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_BLOB_MAX_BYTES = 1024 * 1024 * 1024;
const MEMO_MAX = 2000;       // hot entries kept in memory, so a re-render reads no disk

// Whether two answers say the same thing. An answer read back from the catalog's tables has its fields
// in the tables' order and leaves out what was empty, and neither is a change.
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const k of Object.keys(v).sort()) if (v[k] != null) out[k] = canonical(v[k]);
  return out;
}
const sameAnswer = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/**
 * @param {object} o
 * @param {string|null} o.dir    where entries live; null keeps everything in memory only
 * @param {object} [o.backend]   where entries live instead (catalogfile.js): read, write, clear,
 *                               size. Blobs stay under `dir`.
 * @param {number|(() => number)} [o.ttlMs]  how old an answer may be before it is refreshed behind
 * @param {number} [o.maxBytes]  disk budget; the oldest entries go first past it
 * @param {number} [o.blobMaxBytes]  the same, for the file bytes kept by getBlob/putBlob
 * @param {() => number} [o.now]
 * @param {(line: string) => void} [o.log]
 */
function createStore({ dir, backend = null, ttlMs = DEFAULT_TTL_MS, maxBytes = DEFAULT_MAX_BYTES,
                       blobMaxBytes = DEFAULT_BLOB_MAX_BYTES, now = Date.now, log = () => {} } = {}) {
  const unkept = new Set();     // the kinds of answer that could not be kept, each said once
  const events = new EventEmitter();
  // 'error' is special to EventEmitter — emitted with no listener it throws. Background
  // refresh failures are reported under their own name so nobody has to remember that.
  const inflight = new Map();   // key -> Promise<entry>
  const memo = new Map();       // key -> { value, at }   (insertion order = LRU)
  // What another window wrote: what this one holds of it goes, and its listeners hear.
  const unsubscribe = (backend && backend.subscribe && backend.subscribe(keys => {
    for (const key of keys) {
      memo.delete(key);
      events.emit('changed', key);
    }
  })) || (() => {});
  let tmpSeq = 0;
  let total = 0;                // bytes on disk, from the sweep plus writes since

  const usable = dir
    ? fs.mkdir(dir, { recursive: true }).then(() => sweep()).then(() => true, () => false)
    : Promise.resolve(false);

  const fileOf = key => join(dir, createHash('sha256').update(key).digest('hex') + '.json');
  const blobDir = dir ? join(dir, 'blobs') : null;
  const blobOf = key => join(blobDir, createHash('sha256').update(key).digest('hex') + '.bin');
  let blobTotal = null;         // bytes of blobs on disk, counted on the first write

  function remember(key, ent) {
    memo.delete(key);
    memo.set(key, ent);
    if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value);
    return ent;
  }

  async function read(key) {
    const hot = memo.get(key);
    if (hot) return remember(key, hot);
    if (backend) {
      // No answer either way when it can't be reached: not cached is what that means to a caller.
      const e = await backend.read(key).catch(() => null);
      return e ? remember(key, { value: e.value, at: e.at }) : null;
    }
    if (!await usable) return null;
    try {
      const e = JSON.parse(await fs.readFile(fileOf(key), 'utf8'));
      // A hash collision is not going to happen, but a file that names another key is a
      // file this read must not serve.
      if (!e || e.key !== key) return null;
      return remember(key, { value: e.value, at: e.at });
    } catch (_) {
      return null;   // absent, or unreadable: either way, not an answer
    }
  }

  async function write(key, value) {
    const ent = remember(key, { value, at: now() });
    if (backend) {
      // Memory still holds it, as when a file could not be written. Said, or it is only noticed offline, after a restart.
      await backend.write(key, ent.at, value).catch(e => {
        const kind = String(key).split('\0')[0];
        if (unkept.has(kind)) return;
        unkept.add(kind);
        log(`${kind} read from OneLake could not be kept on this machine: ${(e && e.message) || e}`);
      });
      return ent;
    }
    if (!await usable) return ent;
    const file = fileOf(key);
    const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
    const body = JSON.stringify({ key, at: ent.at, value });
    try {
      await fs.writeFile(tmp, body);
      // Windows refuses a rename over a file another reader holds for a moment; the
      // window is a read, not a lock, so a few short retries cover it.
      for (let attempt = 0; ; attempt++) {
        try { await fs.rename(tmp, file); break; }
        catch (e) {
          if (attempt >= 4) throw e;
          await new Promise(r => setTimeout(r, 25 * (attempt + 1)));
        }
      }
      total += body.length;
      if (total > maxBytes) await prune();
    } catch (_) {
      // Memory still holds it; the disk copy is an optimisation, never a failure.
      fs.rm(tmp, { force: true }).catch(() => {});
    }
    return ent;
  }

  // Single-flight per key: a tree that draws three nodes off one listing, a prefetch and
  // a click on the same table — each asks once and they share the answer.
  function fetchOnce(key, fetcher) {
    let p = inflight.get(key);
    if (!p) {
      p = (async () => {
        try {
          const before = await read(key);
          const ent = await write(key, await fetcher());
          if (before && !sameAnswer(before.value, ent.value)) events.emit('changed', key, ent.value);
          return ent;
        } catch (e) {
          // Why what is kept is old, for the tree to say. Being offline says nothing about the listing.
          if (backend && backend.noteFailure && !(e && e.offline)) {
            try { backend.noteFailure(key, now(), (e && e.message) || e); } catch (_) {}
          }
          throw e;
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, p);
    }
    return p;
  }

  /**
   * The answer for `key`: from disk at once when there is one (refreshed behind the caller
   * once older than the TTL), otherwise fetched now. `fresh` skips the disk — that is what
   * a Refresh button means. A failed fetch with nothing cached throws; a failed background
   * refresh keeps the cached answer and says so through 'refresh-failed'.
   */
  async function get(key, fetcher, { fresh = false, ttl = ttlMs } = {}) {
    if (typeof ttl === 'function') ttl = ttl();
    if (!fresh) {
      const hit = await read(key);
      if (hit) {
        const age = now() - hit.at;
        if (age > ttl) {
          fetchOnce(key, fetcher).catch(e => events.emit('refresh-failed', key, e));
        }
        return { value: hit.value, at: hit.at, cached: true, stale: age > ttl };
      }
    }
    const ent = await fetchOnce(key, fetcher);
    return { value: ent.value, at: ent.at, cached: false, stale: false };
  }

  // A value the caller computed itself (a table's first rows), and its read-back.
  const put = (key, value) => write(key, value).then(() => {});
  const peek = async key => { const e = await read(key); return e ? e.value : undefined; };
  // The same, with when it was stored: { value, at }, or null. Never fetches, never refreshes.
  const known = async key => { const e = await read(key); return e ? { value: e.value, at: e.at } : null; };
  // When it was stored, or null, with no reading of a whole listing for that.
  const keptAt = async key => {
    const hot = memo.get(key);
    if (hot) return hot.at;
    if (backend && backend.keptAt) { try { return backend.keptAt(key); } catch (_) { return null; } }
    const e = await read(key);
    return e ? e.at : null;
  };
  // Every table's metadata at one go, or null where that isn't how it is kept.
  const allTables = async () => {
    if (!backend || !backend.allTables) return null;
    try { return backend.allTables(); } catch (_) { return null; }
  };
  // Why the last read of this entry failed: { at, error }, or null. Read at once, for drawing a node.
  const failureOf = key => {
    if (!backend || !backend.failureOf) return null;
    try { return backend.failureOf(key); } catch (_) { return null; }
  };

  // ---------------------------------------------------------------------------
  // Disk budget
  // ---------------------------------------------------------------------------
  async function entries(where = dir, ext = '.json') {
    const out = [];
    let names = [];
    try { names = await fs.readdir(where); } catch (_) { return out; }
    for (const n of names) {
      const p = join(where, n);
      try {
        const st = await fs.stat(p);
        // A tmp left by a crashed write is garbage once it is a minute old.
        if (n.endsWith('.tmp')) {
          if (now() - st.mtimeMs > 60_000) await fs.rm(p, { force: true }).catch(() => {});
          continue;
        }
        if (n.endsWith(ext)) out.push({ p, bytes: st.size, at: st.mtimeMs });
      } catch (_) {}
    }
    return out;
  }

  async function sweep() {
    const list = await entries();
    total = list.reduce((n, e) => n + e.bytes, 0);
    if (total > maxBytes) await prune(list);
  }

  // Oldest first, down to 80% — so the next write does not land straight back here.
  async function trim(list, budget) {
    list.sort((a, b) => a.at - b.at);
    let n = list.reduce((sum, e) => sum + e.bytes, 0);
    for (const e of list) {
      if (n <= budget * 0.8) break;
      await fs.rm(e.p, { force: true }).catch(() => {});
      n -= e.bytes;
    }
    return n;
  }
  async function prune(list) {
    total = await trim(list || await entries(), maxBytes);
  }

  // ---------------------------------------------------------------------------
  // File bytes (blobs)
  // ---------------------------------------------------------------------------
  // A Files/ object's bytes, as they were: one .bin per key under blobs/, written whole
  // and renamed into place like an entry. The caller puts the file's version in the key
  // (onelake.js), so nothing here can go stale — it can only go unused, and the oldest
  // unused goes first past the budget. A read touches the file, so "oldest" is "least
  // recently read".
  async function getBlob(key) {
    if (!blobDir || !await usable) return null;
    try {
      const p = blobOf(key);
      const buf = await fs.readFile(p);
      const t = new Date(now());
      fs.utimes(p, t, t).catch(() => {});
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
    } catch (_) {
      return null;
    }
  }

  // Whether it is kept, with no read of it: the tree asks this of every file it draws.
  const hasBlob = key => (blobDir ? fs.access(blobOf(key)).then(() => true, () => false) : Promise.resolve(false));

  async function putBlob(key, bytes) {
    if (!blobDir || !await usable || !(bytes.length <= blobMaxBytes * 0.5)) return;
    const file = blobOf(key);
    const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      await fs.mkdir(blobDir, { recursive: true });
      if (blobTotal == null) blobTotal = (await entries(blobDir, '.bin')).reduce((n, e) => n + e.bytes, 0);
      await fs.writeFile(tmp, bytes);
      await fs.rename(tmp, file);
      blobTotal += bytes.length;
      if (blobTotal > blobMaxBytes) blobTotal = await trim(await entries(blobDir, '.bin'), blobMaxBytes);
    } catch (_) {
      // Not kept is not a failure: the caller already has the bytes.
      fs.rm(tmp, { force: true }).catch(() => {});
    }
  }

  // What another window cleared: nothing here is true any more, and there is nothing on disk to do.
  const forget = () => { memo.clear(); };

  const everything = async () => [...await entries(), ...(blobDir ? await entries(blobDir, '.bin') : [])];

  async function clear() {
    memo.clear();
    const kept = backend ? await backend.size().catch(() => 0) : 0;
    if (backend) await backend.clear().catch(() => {});
    if (!await usable) return kept;
    const list = await everything();
    for (const e of list) await fs.rm(e.p, { force: true }).catch(() => {});
    total = 0;
    blobTotal = 0;
    return kept + list.reduce((n, e) => n + e.bytes, 0);
  }

  // The last snapshot read under a table's metadata folder, from the catalog itself, as a statement can
  // have read another since anything here was kept: { location, at }, or null.
  async function latestRead(dir) {
    if (!backend || !backend.latestRead) return null;
    try { return backend.latestRead(dir); } catch (_) { return null; }
  }

  // What has no key: how much tables are used (catalogfile.js). Null where that isn't kept, or can't be
  // reached: it only ever makes the background quieter.
  const usage = (method, ...args) => {
    if (!backend || !backend[method]) return null;
    try { return backend[method](...args); } catch (_) { return null; }
  };

  async function size() {
    const kept = backend ? await backend.size().catch(() => 0) : 0;
    if (!await usable) return kept;
    // With a backend, all `dir` holds is blobs.
    const here = backend && blobDir ? await entries(blobDir, '.bin') : await everything();
    return kept + here.reduce((n, e) => n + e.bytes, 0);
  }

  return {
    get, put, peek, known, keptAt, allTables, failureOf, latestRead, usage, clear, forget, size, getBlob, hasBlob, putBlob,
    on: (ev, fn) => { events.on(ev, fn); return () => events.off(ev, fn); },
    // Swapped out (onelake.useStore): another window's writes are no longer this store's news.
    close: () => { unsubscribe(); memo.clear(); },
  };
}

/**
 * The cache's other half: a kept answer is trusted until using it fails. Then it is read again
 * once, and the work tried again only if the answer changed; otherwise the first error stands,
 * and so it does when the read itself fails, offline say.
 * @template A, R
 * @param {(o: {fresh?: boolean}) => Promise<A>} read  the answer: the kept one, or with `fresh` OneLake's
 * @param {(answer: A) => Promise<R>} use
 * @param {(e: any) => boolean} isStale  whether this failure can mean the answer was out of date
 * @param {(a: A, b: A) => boolean} [same]  whether two answers say the same thing
 * @returns {Promise<R>}
 */
async function revalidate(read, use, isStale, same = sameAnswer) {
  const kept = await read({});
  try { return await use(kept); }
  catch (e) {
    if (!isStale(e)) throw e;
    const now = await read({ fresh: true }).catch(() => { throw e; });
    if (same(now, kept)) throw e;
    return use(now);
  }
}

module.exports = { createStore, revalidate, sameAnswer };
