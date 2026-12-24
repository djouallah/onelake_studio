'use strict';
// =============================================================================
// onelake.js — OneLake, cache first
// =============================================================================
// Everything the extension knows about OneLake comes through here, and everything here
// comes through the store: a listing or a table's metadata that was ever fetched is on
// screen at once, from disk, and refreshed behind the user once it is older than the TTL.
// The tree, the panel and anything else that asks all share one answer per key, one
// request per key in flight, and one 'changed' event when OneLake's answer moves.
//
// A table's first rows are kept too, under the table's metadata-location: a snapshot is
// immutable, so rows read from it can never be stale, and a table opened once opens
// again — even after a restart — without a single request to OneLake. A Files/ object's
// bytes are kept the same way, under the version its cached listing gave (readBytes).
// A workspace's semantic models, apps and notebooks (Fabric's API, not OneLake) are listings like the others.
//
// No `vscode` import: catalog.js does the HTTP, store.js the disk, and the tests drive
// this with fakes of both.
// =============================================================================

const { sqlStr } = require('../sql');
const { mapPool } = require('./http');
const names = require('../names');
const deltalog = require('../lake/deltalog');
const { revalidate } = require('./store');

const PEEK_ROWS = 1000;   // when the caller names no number: selectTopRows' default
const PREFETCH_WORKERS = 2;
// A table is in use when statements read it this often in this long (syncworker.js).
const IN_USE_READS = 3;
const IN_USE_DAYS = 14;
const IN_USE_MOST = 20;
const DAY_MS = 24 * 3600 * 1000;
const dayOf = ms => Math.floor(ms / DAY_MS);
const inUseFrom = () => dayOf(Date.now()) - IN_USE_DAYS + 1;

// The parts of an Iceberg metadata document the panel shows, worked out once here so a
// multi-megabyte document with a long snapshot history is not what gets stored or posted.
function summarize(metadata, metadataLocation) {
  const curId = metadata['current-snapshot-id'];
  // Guessing is worse than failing: the last element of the snapshot list is not defined
  // to be the current one.
  if (curId == null) throw new Error('the table metadata has no current-snapshot-id — it is incomplete');
  const snapshots = metadata.snapshots || [];
  const schema = (metadata.schemas || []).find(s => s['schema-id'] === metadata['current-schema-id'])
              || (metadata.schemas || [])[0];
  const snap = snapshots.find(s => String(s['snapshot-id']) === String(curId));
  // Which format the table is written in: a Delta table's Stats and History come from its own
  // log rather than from the conversion.
  const { format, deltaVersion } = names.sourceFormat(metadata);
  // Which table this is: one dropped and made again at the same path starts its Delta log over at 0, and
  // what was kept of the old one's log must not answer for it.
  const tableUuid = metadata['table-uuid'] || null;
  // Where the table's data files are written, as the catalog says it (the write.data.path property): under the
  // workspace's GUID, which a write's storage scopes need (sqltables.js workspaceGuid). The table's location and
  // its metadata file's place name the workspace instead, since 2026-11-15.
  const location = String((metadata.properties || {})['write.data.path'] || metadata.location || '') || null;
  // Listed by the catalog but never written: snapshot -1, no snapshots, no files. DuckDB
  // opens it as an empty table against the right schema.
  if (!snap || String(curId) === '-1' || !snapshots.length) {
    return { empty: true, schemaFields: names.icebergFields(schema), totalRecords: 0, stats: null,
             metadataLocation, format, ...(tableUuid ? { tableUuid } : {}), ...(location ? { location } : {}) };
  }
  return {
    empty: false,
    schemaFields: names.icebergFields(schema),
    totalRecords: Number((snap.summary || {})['total-records']) || null,
    stats: {
      ...names.snapshotStats(metadata, snap),
      format,
      // The Delta version the Iceberg side was converted from: the Stats tab says how far
      // behind the log it is.
      deltaVersion,
      // An Iceberg table's history is its snapshots. A Delta table's is in its log, read
      // only when asked for (delta()).
      history: format === 'iceberg' ? names.icebergHistory(metadata) : null,
    },
    metadataLocation,
    format,
    ...(tableUuid ? { tableUuid } : {}),
    ...(location ? { location } : {}),
  };
}

/**
 * @param {object} o
 * @param {ReturnType<import('./catalog').createCatalog>} o.catalog
 * @param {ReturnType<import('./store').createStore>} o.store
 * @param {() => boolean} [o.prefetchEnabled]
 * @param {{ listSemanticModels(ws: string): Promise<object[]> }} [o.fabric]
 */
// Everything a cache holds (`cached`: onelake's own, above), read from it alone: every workspace
// with its items, their tables and each table's metadata (null when it was never read), and its
// semantic models — or null with no workspace listing. `unseen` counts the listings not cached
// yet. The one walk over the cache: the engine's catalog (extension.js cachedSqlTables, which the
// Go to reads too) and the command line's find.
async function walkCached(cached) {
  const ws = await cached.workspaces();
  if (!ws) return null;
  const out = { at: ws.at, workspaces: [], unseen: { workspaces: 0, items: 0 } };
  // At one go, where they are rows: a query per table is thousands, on the thread that draws the tree.
  const allMeta = cached.allTables ? await cached.allTables() : null;
  const metaOf = [];
  for (const w of ws.value) {
    const models = await cached.models(w);
    const entry = { name: w, items: [], models: (models && models.value) || [] };
    const items = await cached.items(w);
    if (!items) out.unseen.workspaces++;
    for (const it of (items && items.value) || []) {
      const lh = { workspace: w, item: it.name };
      const listed = await cached.tables(lh);
      if (!listed) out.unseen.items++;
      const tables = listed ? listed.value.map(t => ({ ...t, meta: null })) : null;
      for (const t of tables || []) metaOf.push({ lh, t });
      entry.items.push({ ...it, tables });
    }
    out.workspaces.push(entry);
  }
  if (allMeta) {
    for (const { lh, t } of metaOf) t.meta = allMeta.get([lh.workspace, lh.item, t.schema || '', t.table].join('\u0000')) ?? null;
    return out;
  }
  const metas = await mapPool(metaOf, ({ lh, t }) => cached.table(lh, { schema: t.schema, table: t.table }), 16);
  metaOf.forEach(({ t }, i) => { t.meta = metas[i] ? metas[i].value : null; });
  return out;
}

function createOneLake({ catalog, store, prefetchEnabled = () => true, onHit = () => {},
                         tableTtlMs = undefined, listingTtlMs = 5 * 60 * 1000, refreshing = () => true, fabric = null, isOffline = () => false }) {
  // The store is the account's: a different sign-in swaps it (useStore) and every listener
  // follows, so nothing above this module has to know an account changed.
  const subs = [];   // { ev, fn, off }
  function listen(ev, fn) {
    const sub = { ev, fn, off: store.on(ev, fn) };
    subs.push(sub);
    return () => { const i = subs.indexOf(sub); if (i >= 0) { sub.off(); subs.splice(i, 1); } };
  }
  function useStore(next) {
    if (store !== next && store.close) store.close();
    for (const sub of subs) { sub.off(); sub.off = next.on(sub.ev, sub.fn); }
    store = next;
    // The queued keys go with the queue: left in `queued`, they were never prefetched again.
    queue.length = 0;
    queued.clear();
    catalog.reset();
    usePrefixStore();
  }
  // Each item's Iceberg catalog prefix (catalog.js), kept with the rest of the account's
  // answers. No TTL: it is the item's GUIDs, and a stale one is noticed on use.
  // Its answers, like every one below that waits before it is kept, go to the store it was asked with: another account can
  // sign in meanwhile, and what one may read is not the other's.
  function usePrefixStore() {
    const own = store;
    if (catalog.usePrefixStore) catalog.usePrefixStore({
      get: w => own.peek(`irc\u0000${w}`),
      set: (w, prefix) => own.put(`irc\u0000${w}`, prefix),
    });
  }
  usePrefixStore();

  // A listing's directory in its key: Files/'s as it always was, relative to Files/; another area's
  // after a '/' and its name ("/Context/Semantic Views"), which no path relative to Files/ starts with.
  const areaDir = (area, dir) => (!area || area === 'Files' ? dir || ''
    : `/${area}${dir ? `/${names.strip(dir)}` : ''}`);
  const dirOfKey = c => {
    const m = /^\/([^/]+)(?:\/(.*))?$/.exec(c || '');
    return m ? { area: m[1], dir: m[2] || '' } : { dir: c || '' };
  };
  const keys = {
    workspaces: () => 'workspaces',
    items: ws => `items\u0000${ws}`,
    tables: lh => `tables\u0000${lh.workspace}\u0000${lh.item}`,
    schemas: lh => `schemas\u0000${lh.workspace}\u0000${lh.item}`,
    files: (lh, dir) => `files\u0000${lh.workspace}\u0000${lh.item}\u0000${areaDir(lh.area, dir)}`,
    table: (lh, t) => `table\u0000${lh.workspace}\u0000${lh.item}\u0000${t.schema || ''}\u0000${t.table}`,
    peek: loc => `peek\u0000${loc}`,
    rows: loc => `rows\u0000${loc}`,
    models: ws => `models\u0000${ws}`,
    apps: ws => `apps\u0000${ws}`,
    notebooks: ws => `notebooks\u0000${ws}`,
    notebookKind: (ws, id) => `notebook-kind\u0000${ws}\u0000${id}`,
    itemNamed: (wsId, itemId) => `item-named\u0000${wsId}\u0000${itemId}`.toLowerCase(),
    bytes: (ws, path, version) => `bytes\u0000${ws}\u0000${path}\u0000${version}`,
    fileRead: (ws, path, version) => `file-read\u0000${ws}\u0000${names.strip(path)}\u0000${version}`,
    deltaCommits: (lh, t) => `delta-commits\u0000${lh.workspace}\u0000${lh.item}\u0000${t.schema || ''}\u0000${t.table}`,
    // Immutable: the table as of one Delta version, under where the table lives.
    deltaState: (at, v) => `delta-state\u0000${at.workspace}\u0000${at.dir}\u0000${v}`,
  };

  // The store's raw key, turned back into what changed — so a listener can refresh the
  // one tree node, or tell the panel the one table, rather than everything.
  function decode(key) {
    const [kind, a, b, c, d] = key.split('\u0000');
    if (kind === 'workspaces') return { kind };
    if (kind === 'items') return { kind, workspace: a };
    // An item's schemas are drawn with its tables.
    if (kind === 'tables' || kind === 'schemas') return { kind: 'tables', workspace: a, item: b };
    if (kind === 'files') return { kind, workspace: a, item: b, ...dirOfKey(c) };
    if (kind === 'table') return { kind, workspace: a, item: b, schema: c, table: d };
    if (kind === 'models' || kind === 'apps' || kind === 'notebooks') return { kind, workspace: a };
    return { kind };
  }

  // Read through the store, and tell the read log when the answer came off disk — the
  // other half of what a click cost, beside the requests catalog.js reports.
  // Offline, what is kept is the answer, however old and whoever asks: nothing is refreshed behind
  // the caller, and a miss reaches the fetcher, whose request fails at once (http.js).
  async function get(key, fetcher, o) {
    const t0 = Date.now();
    const r = await store.get(key, fetcher, isOffline() ? { ...o, fresh: false, ttl: Infinity } : refreshing() ? o : { ...o, ttl: Infinity });
    if (r.cached) { try { onHit({ cache: 'hit', ms: Date.now() - t0, path: key.split('\u0000').join(' ') }); } catch (_) {} }
    return r;
  }
  const value = r => r.value;

  const workspaces = (o = {}) => get(keys.workspaces(), () => catalog.listWorkspaces(), o).then(value);
  const items = (ws, o = {}) => get(keys.items(ws), () => catalog.listItems(ws), o).then(value);
  const tables = (lh, o = {}) => {
    // A forced refresh of the listing must reach the catalog's own per-item memo too.
    if (o.fresh) catalog.reset(lh);
    const own = store;
    // Its schemas are kept beside it, from the same request: a schema with no table yet is in no listing of tables.
    // When only they moved, the tables' answer is the same, so the tree is told here.
    return get(keys.tables(lh), async () => {
      let names = null;
      const list = await catalog.listTables(lh, { onSchemas: n => { names = n; } });
      if (names) {
        const before = await own.known(keys.schemas(lh)).catch(() => null);
        await own.put(keys.schemas(lh), names);
        if (!before || JSON.stringify(before.value) !== JSON.stringify(names)) {
          for (const fn of [...schemaSubs]) { try { fn({ kind: 'tables', ...lh }); } catch (_) {} }
        }
      }
      return list;
    }, o).then(value);
  };
  const schemaSubs = new Set();
  const files = (lh, dir = '', o = {}) => get(keys.files(lh, dir), () => catalog.listFiles(lh, dir), o).then(value);
  const models = (ws, o = {}) => {
    if (!fabric) return Promise.reject(new Error('semantic models are not available here'));
    return get(keys.models(ws), () => fabric.listSemanticModels(ws), o).then(value);
  };
  const apps = (ws, o = {}) => {
    if (!fabric) return Promise.reject(new Error('apps are not available here'));
    return get(keys.apps(ws), () => fabric.listApps(ws), o).then(value);
  };
  // A workspace's notebooks, each with its kind (Python or Spark), from the Fabric API.
  const notebooks = (ws, o = {}) => {
    if (!fabric || !fabric.listNotebooks) return Promise.reject(new Error('notebooks are not available here'));
    return get(keys.notebooks(ws), () => fabric.listNotebooks(ws), o).then(value);
  };
  // What a notebook runs on ('python', 'spark', ''), read from its definition once: a notebook's kind does not
  // change, so no TTL.
  const notebookKind = (ws, id, o = {}) => {
    if (!fabric || !fabric.notebookKindOf) return Promise.reject(new Error('notebooks are not available here'));
    const { onNotebook, ...rest } = o;
    return get(keys.notebookKind(ws, id), () => fabric.notebookKindOf(ws, id, { onNotebook }), { ttl: Infinity, ...rest }).then(value);
  };
  // What an item named by GUIDs (a Direct Lake expression's) is called: { workspace, item }, from OneLake's own
  // listings (catalog.itemOf: the storage token, no Fabric API). No TTL: nothing refreshes it behind the caller. It is
  // read again (`fresh`) when the name it gave stops resolving (sqltables.js), past the catalog's memo of the workspaces too.
  const itemNamed = (wsId, itemId, o = {}) =>
    get(keys.itemNamed(wsId, itemId), () => catalog.itemOf(wsId, itemId, { fresh: !!o.fresh && !isOffline() }),
      { ttl: Infinity, ...o }).then(value);

  /**
   * A file's bytes — whole, or the `range` asked for. A Files/ object whose directory
   * listing is cached is kept under the version (etag) that listing gave it, so it is read
   * from OneLake once per version: an unchanged file never again, a rewritten one as soon
   * as its listing has moved, which the listing's own TTL decides. The version comes from
   * the host's listing, never from the page. Anything else is read live.
   */
  async function readBytes(ws, path, { range, maxBytes } = {}) {
    const own = store;
    const version = await versionOf(ws, path);
    if (!version) return catalog.readBytes(ws, path, { range, maxBytes });
    const k = keys.bytes(ws, path, version);
    const t0 = Date.now();
    let bytes = await own.getBlob(k);
    if (bytes) {
      try { onHit({ cache: 'hit', ms: Date.now() - t0, path: `${ws}/${path}`, bytes: bytes.length }); } catch (_) {}
    } else {
      // A header sniff of a file not kept yet stays a range read: the whole file is not
      // worth pulling to answer 16 bytes.
      if (range) return catalog.readBytes(ws, path, { range, maxBytes });
      bytes = await catalog.readBytes(ws, path, { maxBytes });
      await own.putBlob(k, bytes);
    }
    const out = range ? sliceRange(bytes, range) : bytes;
    // A kept file can be larger than this caller reads: a Save keeps it whole, whatever its size.
    if (maxBytes > 0 && out.length > maxBytes) {
      const e = new Error(`${path} is ${names.fmtBytes(out.length)}: more than the ${names.fmtBytes(maxBytes)} that is read here`);
      e.code = 'TOO_LARGE';
      throw e;
    }
    return out;
  }

  // `item/Files/a/b.png` -> the version of b.png in the cached listing of Files/a; the same in a
  // lakehouse's other areas (Context/, SystemContext/).
  async function versionOf(ws, path) {
    const p = names.strip(path);
    const at = names.areaOf(p);
    if (!at || !at.rest) return '';
    const dir = at.rest.split('/').slice(0, -1).join('/');
    const listing = await store.peek(keys.files({ workspace: ws, item: at.item, area: at.area }, dir));
    const entry = (Array.isArray(listing) ? listing : []).find(e => !e.isDir && names.strip(e.path) === p);
    return (entry && entry.version) || '';
  }

  /**
   * A table's metadata, summarised: { empty, schemaFields, totalRecords, stats,
   * metadataLocation }, plus `at` (when OneLake said so) and `cached`.
   */
  //
  // A table's metadata is kept far longer than a listing (`tableTtlMs`, a day by default):
  // the catalog's loadTable is the slow call, and a new snapshot can wait for a Refresh.
  // A Refresh over the table's lakehouse (refreshTables) has its next read go to the
  // catalog in the foreground, once.
  async function table(lh, t, { fresh = false, onWait } = {}) {
    const load = f => get(keys.table(lh, t), async () => {
      try {
        const { metadata, metadataLocation } = await catalog.loadTable(lh, t, { onWait });
        return summarize(metadata, metadataLocation);
      } catch (e) {
        // An answer, not a failure: the tree draws it from here, offline too.
        if (e.notValid) return { format: 'none', notValid: e.message };
        throw e;
      }
    }, { fresh: f, ...(tableTtlMs != null ? { ttl: tableTtlMs } : {}) });
    let r = await load(fresh);
    const wasNotValid = r.cached && !!r.value.notValid;
    // A summary kept before tables had a format is read again once, rather than drawn
    // without one until its TTL runs out. A folder that was no table may have become one, so using
    // that answer reads it again, as using any kept answer that fails does.
    // The read failing keeps what was kept, except an answer that it was no table: that one is what failed.
    if (r.cached && (staleAfterRefresh(keys.table(lh, t), lh, r.at) || !r.value.format || r.value.notValid)) {
      const kept = r;
      r = await load(true).catch(e => { if (kept.value.notValid) throw e; return kept; });
    }
    // A table with nothing in it answers with no rows and no error, so nothing would ever say that
    // answer had gone old: a first write is looked for as a listing's new table is.
    const emptyFor = typeof listingTtlMs === 'function' ? listingTtlMs() : listingTtlMs;
    if (r.cached && r.value.empty && Date.now() - r.at > emptyFor) r = await load(true).catch(() => r);
    // The store says 'changed' only when an answer it had moved; a table read for the first
    // time (a prefetch, a click) is news too — the tree and the engine's catalog both want it.
    // A folder found again to be no table is no news.
    if (!r.cached && !(wasNotValid && r.value.notValid)) for (const fn of [...tableReadSubs]) { try { fn({ ...lh, ...t, value: r.value }); } catch (_) {} }
    if (r.value.notValid) throw Object.assign(new Error(r.value.notValid), { notValid: true });
    return readable({ ...r.value, at: r.at, cached: r.cached });
  }
  // Offline, what was read keeps working. A table can have moved on since: its metadata read again, and
  // its new snapshot's never read, with an older one's files on this machine. A statement then reads that
  // one, and `at` says how old it is. Online the current snapshot is one read away.
  async function readable(meta) {
    if (!isOffline() || !meta.metadataLocation || await rowsKept(meta.metadataLocation)) return meta;
    const older = await olderRead(meta.metadataLocation);
    return older ? { ...meta, metadataLocation: older.location, at: older.at, olderSnapshot: true } : meta;
  }
  const rowsKept = async location => await store.peek(keys.rows(location)) !== undefined
    || await store.peek(keys.peek(location)) !== undefined;
  const olderRead = location => store.latestRead(String(location).slice(0, String(location).lastIndexOf('/') + 1));
  const tableReadSubs = new Set();
  const onTableRead = fn => { tableReadSubs.add(fn); return () => tableReadSubs.delete(fn); };

  // ---------------------------------------------------------------------------
  // A Delta table's own log (deltalog.js), read sparingly: every file is a request.
  // `run(sql)` is the engine's query, for the one log file that is parquet — a checkpoint.
  // ---------------------------------------------------------------------------
  async function deltaTarget(lh, t) {
    const own = store;
    const meta = await table(lh, t);
    if (meta.format !== 'delta') throw new Error(`${t.table} is not written as Delta, so it has no Delta log to read`);
    const at = deltalog.tableDirOf(meta.metadataLocation);
    if (!at) throw new Error('the catalog gave this table no location to find its Delta log at');
    // A log file never changes once written, so its text is kept for good.
    const readText = async path => {
      const k = keys.bytes(at.workspace, path, meta.tableUuid ? `immutable ${meta.tableUuid}` : 'immutable');
      let bytes = await own.getBlob(k);
      if (!bytes) { bytes = await catalog.readBytes(at.workspace, path); await own.putBlob(k, bytes); }
      return new TextDecoder().decode(bytes);
    };
    // The one log file that is rewritten in place: _last_checkpoint.
    const readFresh = async path => new TextDecoder().decode(await catalog.readBytes(at.workspace, path));
    return { meta, at, readText, readFresh };
  }

  function checkpointReader(at, readText, run) {
    return async paths => {
      const out = { metaData: null, protocol: null };
      // A V2 checkpoint may be JSON: actions, one per line, like a commit.
      if (paths.every(p => /\.json$/i.test(p))) {
        for (const p of paths) {
          const c = deltalog.parseCommit(await readText(p));
          out.metaData = out.metaData || c.metaData;
          out.protocol = out.protocol || c.protocol;
        }
        return out;
      }
      if (!run) throw new Error('reading a Delta checkpoint needs the engine');
      // Two columns of one parquet file: DuckDB reads the footer and those column chunks.
      const urls = paths.map(p => sqlStr(names.abfssUrl(at.workspace, p)));
      const res = await run(`SELECT to_json(protocol)::VARCHAR AS protocol, to_json(metaData)::VARCHAR AS metadata ` +
        `FROM read_parquet([${urls.join(', ')}], union_by_name = true) WHERE protocol IS NOT NULL OR metaData IS NOT NULL`);
      for (const r of res.rows || []) {
        if (!out.protocol && r.protocol) out.protocol = JSON.parse(r.protocol);
        if (!out.metaData && r.metadata) out.metaData = JSON.parse(r.metadata);
      }
      return out;
    };
  }

  /**
   * A Delta table as of the version its Iceberg metadata was converted from: protocol,
   * features, properties, partitioning, size. One request the first time (the crc), none
   * after: it is kept per version, and a version never changes.
   */
  async function deltaState(lh, t, { run } = {}) {
    const own = store;
    const { meta, at, readText, readFresh } = await deltaTarget(lh, t);
    const version = meta.stats && meta.stats.deltaVersion;
    if (version == null) throw new Error('the Iceberg metadata does not say which Delta version it was converted from');
    const k = keys.deltaState(at, version);
    const kept = await own.peek(k);
    const uuid = meta.tableUuid || null;
    if (kept && (kept.tableUuid || null) === uuid) {
      const { tableUuid: _, ...state } = kept;
      return { ...state, cached: true };
    }
    const s = await deltalog.readDeltaState({ readText, readFresh, readCheckpoint: checkpointReader(at, readText, run) },
      at.dir, version);
    // Only what the log said. Nothing found is kept nowhere: a version's state never changes, this might.
    if (s.source) await own.put(k, { ...s, ...(uuid ? { tableUuid: uuid } : {}) });
    return { ...s, cached: false };
  }

  /**
   * A page of the table's commits, newest first: { entries, total, latest, oldest }. Only
   * when the History tab asks. The listing is kept like a table's metadata and read again
   * once it is older than the version the Iceberg side names, or after a Refresh; each
   * commit file is read once, ever.
   */
  async function deltaHistory(lh, t, { skip = 0 } = {}) {
    const { meta, at, readText } = await deltaTarget(lh, t);
    const uuid = meta.tableUuid || null;
    const load = f => get(keys.deltaCommits(lh, t), async () => {
      const commits = await deltalog.listCommits(d => catalog.listDir(at.workspace, d), at.dir);
      return uuid ? commits.map(c => ({ ...c, tableUuid: uuid })) : commits;
    }, { fresh: f, ...(tableTtlMs != null ? { ttl: tableTtlMs } : {}) });
    const listing = async ({ fresh }) => {
      let r = await load(!!fresh);
      const newest = r.value.length ? r.value[0].version : -1;
      const behind = meta.stats && meta.stats.deltaVersion != null && newest < meta.stats.deltaVersion;
      // Another table's log, one dropped and made again at the same path.
      const another = r.value.length > 0 && (r.value[0].tableUuid || null) !== uuid;
      if (r.cached && (behind || another || staleAfterRefresh(keys.deltaCommits(lh, t), lh, r.at))) r = await load(true);
      return r.value;
    };
    // A kept listing can name commits log retention has deleted since.
    return revalidate(listing, async commits => {
      if (!commits.length) throw Object.assign(new Error('the Delta log has no commits'), { empty: true });
      return {
        entries: await deltalog.readHistoryPage(readText, at.dir, commits, skip),
        total: commits.length,
        latest: commits[0].version,
        oldest: commits[commits.length - 1].version,
      };
    }, e => e.empty || e.status === 404 || /HTTP 404/.test(e.message || ''));
  }

  // When a Refresh last covered a lakehouse: everything, a workspace, or one item.
  const refreshes = new Map();   // `${workspace}\0${item}` ('' for all) -> ms
  function refreshTables({ workspace, item } = {}) {
    refreshes.set(`${workspace || ''}\u0000${(workspace && item) || ''}`, Date.now());
  }
  // Whether a kept answer is from before the last Refresh over its lakehouse, so it is read again. One from the same
  // millisecond as the Refresh can't be told apart by its time: it is read again once for that Refresh, not after.
  const rereadFor = new Map();   // key -> the Refresh (ms) it was read again for
  function staleAfterRefresh(key, lh, at) {
    const since = refreshedSince(lh);
    if (!since || at > since || (at === since && rereadFor.get(key) === since)) return false;
    rereadFor.set(key, since);
    return true;
  }
  function refreshedSince(lh) {
    let at = 0;
    for (const [k, ms] of refreshes) {
      const [w, i] = k.split('\u0000');
      if ((!w || w === lh.workspace) && (!i || i === lh.item)) at = Math.max(at, ms);
    }
    return at;
  }

  /**
   * The table's first rows, read once per snapshot. `run(sql)` is the engine's query —
   * passed in, because the engine belongs to the window and this module does not.
   */
  async function peek(lh, t, run, limit = PEEK_ROWS) {
    const own = store;
    const want = Math.max(1, Math.floor(Number(limit)) || PEEK_ROWS);
    const meta = await table(lh, t);
    if (meta.empty) {
      const cols = meta.schemaFields || [];
      return { fields: cols.map(f => ({ name: f.name, type: f.type })), rows: [], numRows: 0, cached: true };
    }
    if (!meta.metadataLocation) throw new Error('the catalog gave this table no metadata location');
    const k = keys.peek(meta.metadataLocation);
    const hit = await own.peek(k);
    // Kept with the number it was read with (100 before it was kept): it serves any number up to that, or
    // every number when the table had fewer rows. Offline, what is kept is what there is.
    const had = hit && (hit.limit ?? 100);
    if (hit && (want <= had || (hit.rows || []).length < had || isOffline())) {
      const rows = (hit.rows || []).slice(0, want);
      return { ...hit, rows, numRows: rows.length, cached: true };
    }
    const res = await run(`SELECT * FROM ${names.sqlNameOf(lh, t)} LIMIT ${want}`);
    const out = { fields: res.fields, rows: res.rows, numRows: res.numRows, limit: want };
    await own.put(k, out);
    return { ...out, cached: false };
  }

  // A statement has read this table's rows, at this snapshot: what it read works offline from now on.
  const rowsReadSubs = new Set();
  const onRowsRead = fn => { rowsReadSubs.add(fn); return () => rowsReadSubs.delete(fn); };
  async function rowsRead(location) {
    await store.put(keys.rows(location), true);
    for (const fn of [...rowsReadSubs]) { try { fn(location); } catch (_) {} }
  }
  // The same for a file, under the version its listing gives: a file rewritten since is not this one.
  // A URL no listing knows, by GUIDs say, has no node in the tree to tell.
  async function fileRead(url) {
    const m = /^abfss:\/\/([^@/]+)@[^/]+\/(.+)$/i.exec(String(url));
    if (!m) return;
    const own = store;
    const version = await versionOf(m[1], m[2]);
    if (!version) return;
    const k = keys.fileRead(m[1], m[2], version);
    if (await own.peek(k) !== undefined) return;
    await own.put(k, true);
    for (const fn of [...rowsReadSubs]) { try { fn(url); } catch (_) {} }
  }

  // How much tables are used, and what was read of them whole. A table here is as a listing names it:
  // { workspace, item, schema, table }, with the item's folder.
  const usage = {
    note: list => store.usage('noteUse', list, dayOf(Date.now())),
    inUse: () => store.usage('tablesInUse', inUseFrom(), IN_USE_READS, IN_USE_MOST) || [],
    // How often it was read, if that makes it in use, and otherwise 0.
    readsInUse: t => {
      const reads = store.usage('readsOf', t, inUseFrom()) || 0;
      return reads >= IN_USE_READS ? reads : 0;
    },
    kept: (t, location) => store.usage('keptAs', t, location),
    latestKept: t => store.usage('latestKept', t),
    noteKept: (t, kept) => store.usage('noteKept', t, kept),
    keptSince: at => store.usage('keptSince', at) || 0,
    offlineModels: () => store.usage('offlineModels') || [],
    setOffline: (catalog, model, on, at) => store.usage('setOffline', catalog, model, on, at),
    prune: () => store.usage('pruneUse', inUseFrom(), Date.now() - IN_USE_DAYS * DAY_MS),
  };

  // ---------------------------------------------------------------------------
  // Prefetch: when the user opens a Tables node, read every table's metadata behind them,
  // two at a time, skipping what the store already has. The first click in a lakehouse is
  // then usually a disk read. A click on a table that is still queued simply joins (or
  // starts) its own fetch — the store's single-flight makes the two one request.
  // ---------------------------------------------------------------------------
  const queue = [];
  const queued = new Set();
  let workers = 0;

  function prefetch(lh, list) {
    if (!prefetchEnabled() || isOffline()) return;
    for (const t of list) {
      const k = keys.table(lh, t);
      if (queued.has(k)) continue;
      queued.add(k);
      queue.push({ lh, t, k });
    }
    while (workers < PREFETCH_WORKERS && queue.length) { workers++; drain(); }
  }

  async function drain() {
    try {
      for (let job; (job = queue.shift());) {
        try {
          // Already known: nothing to do. The store refreshes stale entries on read, so a
          // prefetch never needs to force one. A folder that was no table is asked about again,
          // or the tree would go on marking it after it became one.
          const kept = await store.peek(job.k);
          if (kept === undefined || (kept && (!kept.format || kept.notValid))) await table(job.lh, job.t);
        } catch (_) {
          // A table that will not resolve says why when it is clicked; a prefetch that
          // failed has cost nothing the click would not have paid anyway.
        } finally {
          queued.delete(job.k);
        }
      }
    } finally { workers--; }
  }

  // What the store already holds, read without asking OneLake or Fabric — and without the
  // refresh a stale entry would otherwise start: { value, at }, or null. The command line's
  // listings and metadata (agent.js) answer from this alone.
  const cached = {
    workspaces: () => store.known(keys.workspaces()),
    items: ws => store.known(keys.items(ws)),
    tables: lh => store.known(keys.tables(lh)),
    schemas: lh => store.known(keys.schemas(lh)),
    files: (lh, dir = '') => store.known(keys.files(lh, dir)),
    models: ws => store.known(keys.models(ws)),
    apps: ws => store.known(keys.apps(ws)),
    notebooks: ws => store.known(keys.notebooks(ws)),
    notebookKind: (ws, id) => store.known(keys.notebookKind(ws, id)),
    table: (lh, t) => store.known(keys.table(lh, t)),
    allTables: () => store.allTables(),
    // Why this is not a valid table, if it was found not to be one, or null.
    notValid: async (lh, t) => {
      const kept = await store.known(keys.table(lh, t));
      return (kept && kept.value.notValid) || null;
    },
    // Whether this table's rows have been read here at its current snapshot. Not whether all of them
    // were: what is kept is the part of each file a statement read. A table nothing was ever written
    // to reads no file. Its first rows kept are rows read, for what was read before this was noted.
    rows: async (lh, t) => {
      const kept = await store.known(keys.table(lh, t));
      const meta = kept && kept.value;
      if (!meta) return false;
      if (meta.empty) return true;
      if (!meta.metadataLocation) return false;
      if (await rowsKept(meta.metadataLocation)) return true;
      // Offline, an older snapshot's rows are what a statement reads (readable).
      return !!isOffline() && !!await olderRead(meta.metadataLocation);
    },
    // Whether this version of a file has been read here: by a statement, what it read of the file, or
    // by the host, the whole file. `entry` is its line in a listing.
    file: async (ws, entry) => !!entry.version && (
      await store.peek(keys.fileRead(ws, entry.path, entry.version)) !== undefined
      || await store.hasBlob(keys.bytes(ws, entry.path, entry.version))),
  };
  // When a listing was last read, or null. For the worker, which asks that of every listing in the tenant.
  const listingAt = t => store.keptAt(t.kind === 'workspaces' ? keys.workspaces()
    : t.kind === 'items' ? keys.items(t.workspace)
    : t.kind === 'tables' ? keys.tables(t)
    : t.kind === 'files' ? keys.files(t, t.dir || '')
    : t.kind === 'models' ? keys.models(t.workspace)
    : t.kind === 'table' ? keys.table(t, t)
    : t.kind === 'notebooks' ? keys.notebooks(t.workspace)
    : keys.apps(t.workspace));
  // Whether a table's rows can't be read from here at all: offline, with none of them read before.
  // Online they are one read away.
  const rowsOutOfReach = async (lh, t) => !!isOffline() && !await cached.rows(lh, t);
  // Why a listing couldn't be read again, with what was kept still on show: { at, error }, or null.
  const listingFailure = n => store.failureOf(
    n.kind === 'workspace' || n.kind === 'items' ? keys.items(n.workspace)
      : n.kind === 'tables' ? keys.tables(n)
      : n.kind === 'dir' ? keys.files(n, n.dir)
      : n.kind === 'models' ? keys.models(n.workspace)
      : n.kind === 'notebooks' ? keys.notebooks(n.workspace)
      : keys.apps(n.workspace));

  return {
    rowsOutOfReach, listingFailure, listingAt,
    workspaces, items, tables, files, table, deltaState, deltaHistory, peek, prefetch, refreshTables, refreshedSince,
    models, apps, notebooks, notebookKind, itemNamed, readBytes, versionOf, cached, rowsRead, fileRead, onRowsRead, usage,
    // The prefix OneLake's Iceberg catalog answers an item to: its GUIDs (a write's catalog, sqltables.js).
    icebergPrefix: lh => (catalog.ircPrefixFor ? catalog.ircPrefixFor(lh) : Promise.resolve(null)),
    // A workspace's GUID from the Fabric API, or null where there is none to ask (sqltables.js lakehouseOf).
    workspaceId: ws => (fabric && fabric.workspaceId ? fabric.workspaceId(ws) : Promise.resolve(null)),
    onChanged: fn => {
      const off = listen('changed', key => fn(decode(key)));
      schemaSubs.add(fn);
      return () => { off(); schemaSubs.delete(fn); };
    },
    onTableRead,
    onRefreshFailed: fn => listen('refresh-failed', (key, e) => fn(decode(key), e)),
    useStore,
    clear: () => { catalog.reset(); return store.clear(); },
    // Another window cleared the cache: what this one holds in memory goes too.
    forgetKept: () => { catalog.reset(); store.forget(); },
    size: () => store.size(),
  };
}

// `bytes=a-b` or `bytes=a-` (host.js admits only those), over bytes already in hand.
function sliceRange(bytes, range) {
  const [, a, b] = /^bytes=(\d+)-(\d*)$/.exec(range) || [];
  if (a == null) return bytes;
  return bytes.subarray(Number(a), b === '' ? bytes.length : Number(b) + 1);
}

module.exports = { createOneLake, summarize, walkCached };
