'use strict';
// =============================================================================
// agent.js — the questions an agent asks, answered by the extension itself
// =============================================================================
// cli.mjs is only a doorbell: it hands its arguments to the running extension (bridge.js)
// and prints what comes back. The answer is made here, with what the extension already
// has — its sign-in, its cache-first OneLake (onelake.js), the Fabric API, the downloaded
// model files, the DAX compiler — so there is one sign-in and one cache, not a second copy
// for the command line. Every statement goes through the engine's guard: it reads, or writes to a lakehouse
// (Iceberg tables, and Files/ by COPY), as a tab's do.
//
//   ls [<ws> [<item>]]               workspaces / items + semantic models / tables
//   models [<ws>]                    semantic models in every workspace (or one), counted
//   items [<ws>]                     lakehouses and warehouses in every workspace (or one), counted
//   files <ws> <item> [<dir>]        a lakehouse's Files/ listing; Context/… or SystemContext/… for those
//   find <text>                      every cached name that contains it: items, tables, columns,
//                                    semantic models, and a downloaded model's tables and measures;
//                                    --fresh reads every listing first
//   table <ws> <item> <schema.table> metadata only
//   exists <ws> <item> <schema.table>  yes (0), no with the closest names (1), or not cached (4)
//   model <ws> <model>               relationships, columns, measures with DAX
//   sql "<sql>"                      a table is workspace.lakehouse.schema.table (a warehouse's
//                                    workspace.item_warehouse.schema.table); a file is
//                                    'ws.lakehouse/Files/x.parquet'; a semantic model is
//                                    ws.model_semanticmodel, AGG("m") its measure m; and SHOW
//                                    SEMANTIC VIEWS / METRICS / DIMENSIONS; --show-sql the compiled SQL
//   status                           this window: build, session, startup, catalog, sync, its files
//   log [<text>]                     this window's own log
//
// No `vscode` import: the extension passes in what it owns.
// =============================================================================

const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const fsp = require('node:fs/promises');
const { fmtBytes, hasFilesArea, AREA_NAMES, isStaging, kindLabel, sqlNameOf, fileSqlName } = require('../core/names');
const { mapPool, offlineError } = require('../core/onelake/http');
const { walkCached } = require('../core/onelake/onelake');
const { readJob } = require('../core/onelake/syncworker');
const { editDistance, deltaTableOf } = require('../core/sqltables');
const { lakehouseHealth } = require('../core/lake/health');
const { sqlStr, isShowAllTables, ALL_TABLES_COUNTED, statementsOf } = require('../core/sql');
const { EXIT, checkRequest, failureJson } = require('./bridge');

const SIGN_IN_TO_FABRIC = 'expand "Semantic models" in the OneLake tree once to sign in to Fabric';
// A kept view's file that is not there any more: OneLake's 404, or no such file on this machine.
const GONE = /\(HTTP 404\)|ENOENT/;

const cell = v => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
function mdTable(cols, rows) {
  const md = v => cell(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  return [`| ${cols.map(md).join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`,
          ...rows.map(r => `| ${r.map(md).join(' | ')} |`)].join('\n');
}
// An empty cell is NULL, so an empty string is written quoted.
const csvOf = (cols, rows) => [cols, ...rows].map(r => r.map(v => {
  if (v === '') return '""';
  const s = cell(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}).join(',')).join('\n');

const fence = (lang, text) => '```' + lang + '\n' + String(text).trim() + '\n```';

/**
 * @param {object} o
 * @param {ReturnType<import('../core/onelake/onelake').createOneLake>} o.onelake
 * @param {() => Promise<object>} o.engine   the extension's engine (engine-host.js)
 * @param {(ws: string, model: string) => string} o.modelPath  where a model's .yaml is downloaded
 * @param {string} o.appDir                  the panel's modules (semantic.js, paths.js)
 * @param {string} o.vendorDir               the vendored DAX compiler and YAML reader
 * @param {ReturnType<import('../core/models/semviews').createSemViews>} o.semviews  the views this machine keeps
 * @param {(n: {workspace: string, model: string, modelId: string}) => Promise<{path: string, text: string}>} [o.fetchModel]
 *   a semantic model's definition read from Fabric again, into its local copy (modelPath)
 * @param {(x: {workspace: string, model: string}) => Promise<object>} [o.openModel]
 *   a semantic model a query names, opened from its local copy and kept as a view
 * @param {(job: object, o?: object) => Promise<any>} [o.readNow]  what --fresh reads: the sync worker's
 *   first job (syncworker.js), so the worker is the one thing asking for listings
 * @param {() => boolean} [o.signedIn]       false: every question is answered UNAVAILABLE
 * @param {() => string|null} [o.offlineReason]  why OneLake cannot be asked now: answers come from the cache
 * @param {{ status: () => Promise<object>, log: (o: {limit?: number, text?: string}) => string[] }} [o.diagnostics]
 *   this window on itself: for debugging it, signed in or not, with nothing asked of OneLake
 */
// What `status` knows, as `a.b: value` lines. A list of objects is a line each.
function printedLines(value, prefix = '') {
  if (Array.isArray(value)) {
    if (!value.length) return [`${prefix}: none`];
    if (value.some(v => v && typeof v === 'object')) return value.map(v => `${prefix}: ${JSON.stringify(v)}`);
    return [`${prefix}: ${value.join(', ')}`];
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => printedLines(v, prefix ? `${prefix}.${k}` : k));
  }
  return [`${prefix}: ${value}`];
}

// The names nearest what was asked for, whole or by a dotted part (dbo.orders for orderz, data.Lakehouse
// for dta), and none that are nothing like it.
function closestNames(wanted, names, most = 5) {
  const q = String(wanted).toLowerCase();
  const far = Math.max(2, Math.ceil(q.length / 2));
  const score = name => {
    const s = name.toLowerCase();
    return s.includes(q) || q.includes(s) ? 0 : Math.min(editDistance(q, s), ...s.split('.').map(p => editDistance(q, p)));
  };
  return names.map(name => ({ name, d: score(name) })).filter(x => x.d <= far)
    .sort((a, b) => a.d - b.d || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).slice(0, most).map(x => x.name);
}

function createAgent({ onelake, engine, modelPath, appDir, vendorDir, daxSqlPin, yamlPin, semviews,
                       readNow = (job, o) => readJob(onelake, job, o),
                       fetchModel = null, openModel = null, nameTables = null,
                       signedIn = () => true, offlineReason = () => null, diagnostics = null }) {
  let mods = null;
  async function modules() {
    if (mods) return mods;
    const load = p => import(pathToFileURL(p).href);
    const dir = typeof appDir === 'function' ? await appDir() : appDir;
    const [paths, semantic, c, t, o, m, d, y] = await Promise.all([
      load(join(dir, 'paths.js')), load(join(dir, 'semantic.js')),
      load(join(vendorDir, 'npm', daxSqlPin, 'src', 'index.js')),
      load(join(vendorDir, 'npm', daxSqlPin, 'formats', 'tmsl.js')),
      load(join(vendorDir, 'npm', daxSqlPin, 'formats', 'ossie.js')),
      load(join(vendorDir, 'npm', daxSqlPin, 'formats', 'model.js')),
      load(join(vendorDir, 'npm', daxSqlPin, 'formats', 'tmdl.js')),
      load(join(vendorDir, 'npm', yamlPin, '+esm.js')),
    ]);
    // A model's Direct Lake tables are named by the extension, which reads the names behind their GUIDs from
    // OneLake's own listings (catalog.itemOf): the same SQL names the panel's models use.
    semantic.setTableNamer(list => (nameTables ? nameTables(list)
      : Promise.reject(new Error('Direct Lake tables cannot be named here'))));
    // An Ossie dataset with no fields has its lakehouse table's columns, as Fabric gives it them.
    semantic.setColumnReader(async x => (await onelake.table({ workspace: x.workspace, item: `${x.lakehouse}.Lakehouse` },
      { schema: x.schema, table: x.table })).schemaFields || []);
    // What semantic.js uses of dax-sql, in one shape for the panel and here; its readers need it before any view.
    const compiler = semantic.compilerBundle(c, t, o, m, d, y);
    semantic.useModules(compiler);
    mods = { paths, semantic, compiler };
    return mods;
  }

  const exists = p => fsp.stat(p).then(() => true, () => false);

  // ---------------------------------------------------------------------------
  // Listings and metadata are answered from what the extension already has on disk, and
  // never fetched: the command line does not sign anyone in, start an export, or list a
  // workspace behind the user's back. `--fresh` is the one way to have it ask OneLake or
  // Fabric. A query (sql) reads OneLake — that is what a query is for.
  // ---------------------------------------------------------------------------
  const notCached = (what, how) => (offlineReason() ? offlineError(offlineReason(), what) : null) || Object.assign(
    new Error(`${what} is not cached yet — ${how} in the OneLake Studio tree, or add --fresh to read it now`),
    { notCached: true });
  const IN_TREE = {
    workspaces: ['the workspace list', 'sign in and open the explorer'],
    items: ws => [`${ws}'s lakehouses and warehouses`, `expand ${ws}`],
    models: ws => [`${ws}'s semantic models`, `expand "Semantic models" under ${ws}`],
    tables: lh => [`${lh.workspace}/${lh.item}'s tables`, `expand ${lh.item}`],
    table: (lh, t) => [`${lh.workspace}/${lh.item} ${t.schema}.${t.table}'s metadata`, 'open the table'],
    files: (lh, dir) => [`${lh.workspace}/${lh.item} ${lh.area || 'Files'}/${dir}`, `expand ${lh.area || 'Files'}/${dir} under ${lh.item}`],
  };
  const size = v => (v > 0 ? fmtBytes(v) : '—');
  const when = ms => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '—');

  // A table named as `schema.table`, or bare: a bare name is looked up in the item's cached
  // listing, so a schema-less item's table (schema '') is found rather than guessed as dbo.
  async function tableOf(lh, name) {
    const dot = name.indexOf('.');
    if (dot > 0) return { schema: name.slice(0, dot), table: name.slice(dot + 1) };
    const listed = await onelake.cached.tables(lh);
    const hits = ((listed && listed.value) || []).filter(t => t.table.toLowerCase() === name.toLowerCase());
    if (hits.length === 1) return { schema: hits[0].schema || '', table: hits[0].table };
    if (hits.length > 1) throw new Error(`"${name}" is in ${hits.length} schemas — name it as <schema>.${name}`);
    return { schema: 'dbo', table: name };
  }

  // A downloaded model, read from its file on disk: how many tables and measures, and their
  // names with their columns — for `models` and `find`. Null when it does not parse.
  async function modelSummary(path) {
    try {
      const { semantic, compiler } = await modules();
      const bim = semantic.bimOf(path, await fsp.readFile(path, 'utf8'), compiler);
      // As dax-sql lists the model (describe()): no auto date table, a hidden one only for its measures.
      const d = compiler.createCompiler(compiler.tmslToModel(bim)).describe();
      const measuresOf = name => d.measures.filter(m => m.table === name).map(m => m.name);
      const tables = d.tables.filter(t => !t.autoDate && (!t.hidden || measuresOf(t.name).length));
      return {
        tables: tables.map(t => ({ name: t.name, columns: t.columns.map(c => c.name), measures: measuresOf(t.name) })),
        measures: tables.reduce((n, t) => n + measuresOf(t.name).length, 0),
      };
    } catch (_) { return null; }
  }
  // One listing: from disk, or — with --fresh only — a job for the sync worker ahead of the rest. `seen`
  // collects when each answer was stored, for the "as of" note.
  const JOBS = {
    workspaces: () => ({ kind: 'workspaces' }),
    items: workspace => ({ kind: 'items', workspace }),
    models: workspace => ({ kind: 'models', workspace }),
    tables: lh => ({ kind: 'tables', workspace: lh.workspace, item: lh.item }),
    files: (lh, dir) => ({ kind: 'files', workspace: lh.workspace, item: lh.item, ...(lh.area ? { area: lh.area } : {}), dir }),
  };
  async function look(kind, args, { fresh, seen, signal }) {
    if (fresh) return readNow(JOBS[kind](...args), { signal });
    const e = await onelake.cached[kind](...args);
    if (!e) {
      const [what, how] = typeof IN_TREE[kind] === 'function' ? IN_TREE[kind](...args) : IN_TREE[kind];
      throw notCached(what, how);
    }
    if (seen) seen.push(e.at);
    return e.value;
  }

  const ago = at => {
    const min = Math.round((Date.now() - at) / 60000);
    return min < 1 ? 'just now' : min < 120 ? `${min} min ago`
      : min < 2 * 1440 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
  };

  // `items`: the workspace's listing — the cache's, for a listing command; a query passes the
  // one it may fetch.
  function namedItem(items, name) {
    const lc = String(name).toLowerCase();
    return items.find(i => i.name.toLowerCase() === lc) ||
           items.find(i => i.name.toLowerCase().replace(/\.[^.]+$/, '') === lc);
  }
  async function itemOf(ws, name, items) {
    const hit = namedItem(items, name);
    if (!hit) throw new Error(`no item "${name}" in ${ws} — \`ls ${ws}\` lists them`);
    return { workspace: ws, item: hit.name };
  }

  const nameOfTable = t => (t.schema ? `${t.schema}.${t.table}` : t.table);
  // A listing's tables that a name means: schema.table, or bare in whichever schemas have it.
  const tablesNamed = (tables, name) => {
    const q = String(name).toLowerCase();
    return tables.filter(t => nameOfTable(t).toLowerCase() === q || t.table.toLowerCase() === q);
  };
  // A listing was read and this isn't in it, which is an answer. `detail` is --json's.
  function noSuch(what, name, where, names, at) {
    const closest = closestNames(name, names);
    return Object.assign(new Error(`no ${what} "${name}" in ${where}, as of ${ago(at)}` +
      (closest.length ? ` — closest: ${closest.join(', ')}` : '')),
    { detail: { exists: false, closest, listingAsOf: iso(at) } });
  }
  // A listing as `{ value, at }`, or null: from disk, or with --fresh read now.
  const listing = async (kind, args, opts) => (opts.fresh
    ? { value: await look(kind, args, opts), at: Date.now() }
    : onelake.cached[kind](...args));

  async function modelOf(ws, name, opts) {
    const hit = (await look('models', [ws], opts)).find(m => m.name.toLowerCase() === String(name).toLowerCase());
    if (!hit) throw new Error(`no semantic model "${name}" in ${ws} — \`ls ${ws}\` lists them`);
    return hit;
  }

  // The views the extension keeps (semviews.js), defined in dax-sql's registry — the same
  // list the panel has, so a view made in either is named in both.
  const defined = new Set();
  async function syncViews(note) {
    const { semantic, compiler } = await modules();
    const kept = await semviews.texts();
    const names = new Set();   // each view's SQL name (ws.model_semanticmodel), lower-cased
    for (const v of kept) {
      if (!v.schema) continue;   // named before models were ws.model_semanticmodel
      try {
        if (v.error) throw new Error(v.error);
        const m = await semantic.defineView(v.name, v.path, v.text, 'replace', compiler, v.schema, v.lakehouse || null);
        defined.add(m.name.toLowerCase());
        names.add(m.name.toLowerCase());
      } catch (e) { note(`semantic view ${v.schema ? `${v.schema}.` : ''}${v.name} skipped: ${e.message}`); }
    }
    for (const n of [...defined]) if (!names.has(n)) { semantic.dropView(n); defined.delete(n); }
  }

  // `fn` for one workspace, or for every workspace the cache knows. From disk that is quick;
  // with --fresh it is one OneLake or Fabric call per workspace, so a few run at a time. In a
  // sweep, a workspace whose listing is not cached, or cannot be read, is counted and named in a
  // note rather than ending the answer: { missing, failed }. A workspace asked for by name is
  // the whole question, so its failure is the answer's.
  async function eachWorkspace(ws, opts, fn, { note, incomplete }) {
    if (ws) { await fn(ws); return { missing: 0, failed: 0 }; }
    const list = await look('workspaces', [], opts);
    const missing = [];
    let failed = 0, unauthorised = false;
    await mapPool(list, async w => {
      try { await fn(w); }
      catch (e) {
        if (e.notCached) { missing.push(w); return; }
        failed++;
        if (e.status === 401) unauthorised = true;
        note(`${w}: not listed — ${e.message}`);
      }
    }, 4);
    if (missing.length) {
      note(`not cached yet, so not counted: ${missing.sort().join(', ')} — expand them in the OneLake Studio tree, ` +
           'or add --fresh to read them now');
    }
    if (unauthorised) note(SIGN_IN_TO_FABRIC);
    if (missing.length || failed) incomplete();
    return { missing: missing.length, failed };
  }
  const shortfall = ({ missing, failed }) =>
    (missing ? `; ${missing} workspace(s) not cached` : '') + (failed ? `; ${failed} could not be read` : '');
  // Sorted by code unit, never by locale: the same answer on every machine.
  const order = (a, b) => { const x = String(a ?? ''), y = String(b ?? ''); return x < y ? -1 : x > y ? 1 : 0; };
  const byColumns = n => (a, b) => {
    for (let i = 0; i < n; i++) { const c = order(a[i], b[i]); if (c) return c; }
    return 0;
  };
  // A column: its name and type in --csv and --json, and how a person reads it in Markdown
  // (`label`, `show`). The rows are always the raw values.
  const col = (name, type = 'text', label = name, show = null) => ({ name, type, label, show });
  const count = v => (v == null ? '—' : Number(v).toLocaleString('en'));
  // `sql`'s columns: Markdown marks a NULL, so a blank is an empty string.
  const sqlCol = (name, type) => col(name, type, name, v => (v == null ? 'NULL' : v));
  const COLS = {
    downloaded: col('downloaded', 'boolean', '', v => (v ? 'downloaded' : '')),
    staging: col('staging', 'boolean', '', v => (v ? 'staging' : '')),
    bytes: col('bytes', 'integer', 'size', size),
    lastWrite: col('last_write', 'timestamp', 'last write (UTC)', when),
  };
  const iso = ms => (ms ? new Date(ms).toISOString() : null);

  // find --fresh: every listing it searches, read into the cache it walks. A few at a time, and
  // kept as each one comes, so a run stopped by --timeout leaves the next one further on. A
  // listing that fails is counted, not the end of the answer: no Fabric sign-in fails them all.
  async function readListings(opts, io) {
    const failed = [];
    let unauthorised = false;
    const attempt = async (what, read) => {
      if (opts.signal && opts.signal.aborted) return [];
      try { return await read(); }
      catch (e) {
        failed.push(`${what}: ${e.message}`);
        if (e.status === 401) unauthorised = true;
        return [];
      }
    };
    await mapPool(await look('workspaces', [], opts), async w => {
      const items = await attempt(`${w}'s items`, () => look('items', [w], opts));
      await attempt(`${w}'s semantic models`, () => look('models', [w], opts));
      await mapPool(items, i => attempt(`${w}/${i.name}'s tables`,
        () => look('tables', [{ workspace: w, item: i.name }], opts)), 4);
    }, 4);
    if (failed.length) {
      io.incomplete();
      io.note(`${failed.length} listing(s) could not be read. The first: ${failed[0]}`);
    }
    if (unauthorised) io.note(SIGN_IN_TO_FABRIC);
  }

  // ---------------------------------------------------------------------------
  // Every command writes to `io`: table() its answer, out() the prose around it for a person
  // to read (Markdown only), data() what --json carries beside its tables, note() to stderr
  // (--json's `notes`), and incomplete() when something it should have read, it did not.
  // ---------------------------------------------------------------------------
  const commands = {
    async status(_, opts, io) {
      if (!diagnostics) throw new Error('this is not available here');
      const s = await diagnostics.status();
      io.data(s);
      io.out(printedLines(s).join('\n'));
    },
    async log([text], opts, io) {
      if (!diagnostics) throw new Error('this is not available here');
      const lines = diagnostics.log({ limit: opts.explicitLimit ?? 200, text });
      io.data({ lines });
      io.out(lines.join('\n') || '(nothing)');
    },
    async ls([ws, item], opts, io) {
      if (!ws) {
        io.table([col('workspace')], (await look('workspaces', [], opts)).map(w => [w]), { sort: 1 });
        return;
      }
      if (!item) {
        if (opts.csv) throw usage(`ls <ws> is two tables: items ${ws} --csv, models ${ws} --csv`);
        // Either half may be cached without the other: each says so on its own.
        let shown = 0;
        try {
          io.table([col('item'), col('kind')], (await look('items', [ws], opts)).map(i => [i.name, i.kind]), { name: 'items', sort: 2 });
          shown++;
        } catch (e) { if (!e.notCached) throw e; io.note(e.message); io.incomplete(); }
        try {
          const rows = [];
          for (const m of await look('models', [ws], opts)) {
            rows.push([m.name, await exists(modelPath(ws, m.name)), m.description]);
          }
          if (shown) io.out('');
          io.table([col('semantic model'), COLS.downloaded, col('description')], rows,
                   { name: 'models', sort: 1, empty: 'No semantic models.' });
          shown++;
        } catch (e) {
          io.incomplete();
          if (e.notCached) io.note(e.message);
          else io.note(`semantic models not listed: ${e.message}` + (e.status === 401 ? ` — ${SIGN_IN_TO_FABRIC}` : ''));
        }
        if (!shown) throw notCached(`${ws}`, `expand ${ws}`);
        return;
      }
      const lh = await itemOf(ws, item, await look('items', [ws], opts));
      const tables = await look('tables', [lh], opts);
      // Each table's size and last write, from its metadata where the cache has it — the
      // tree reads every table's metadata once its Tables node is open.
      let known = 0;
      const rows = [];
      for (const t of tables) {
        const e = await onelake.cached.table(lh, t);
        const m = e ? e.value : null, s = (m && m.stats) || {};
        if (m) known++;
        // It has no name to read it by.
        rows.push([t.schema ? `${t.schema}.${t.table}` : t.table, m && m.notValid ? null : sqlNameOf(lh, t),
          m && m.totalRecords != null ? Number(m.totalRecords) : null,
          s.totalFilesSize != null ? Number(s.totalFilesSize) : null,
          s.totalDataFiles != null ? Number(s.totalDataFiles) : null, iso(s.snapshotTs)]);
      }
      io.table([col('table'), col('sql_name', 'text', 'in sql', v => (v == null ? 'not a valid table' : v)), col('rows', 'integer', 'rows', count), COLS.bytes,
                col('files', 'integer', 'files', v => (v == null ? '—' : v)), COLS.lastWrite], rows, { sort: 2 });
      io.out(`\n${tables.length} table(s), ${known} with metadata cached` +
        (known < tables.length ? ' — open the rest in the tree for their sizes' : ''));
    },

    // A lakehouse's Files/ — the listing the tree read when that folder was expanded. A `dir` that starts
    // with Context/ or SystemContext/ is in that area instead: a semantic view's YAML, Fabric's TMDL of it.
    async files([ws, item, dir = ''], opts, io) {
      const found = await itemOf(ws, item, await look('items', [ws], opts));
      if (!hasFilesArea(found.item)) throw new Error(`${found.item} has no Files area — only a lakehouse does`);
      const raw = String(dir).replace(/^\/+|\/+$/g, '');
      const area = AREA_NAMES.find(a => raw.toLowerCase() === a.toLowerCase() || raw.toLowerCase().startsWith(`${a.toLowerCase()}/`)) || 'Files';
      const d = raw.toLowerCase() === area.toLowerCase() ? '' : raw.toLowerCase().startsWith(`${area.toLowerCase()}/`) ? raw.slice(area.length + 1) : raw;
      const lh = area === 'Files' ? found : { ...found, area };
      const entries = await look('files', [lh, d], opts);
      const where = `${area}/${d}`;
      io.table([col('name'), col('sql_name', 'text', 'in sql'), col('type', 'text', ''), col('bytes', 'integer', 'size', v => (v == null ? '' : size(v)))],
               entries.map(e => [e.name, sqlStr(fileSqlName(lh, d ? `${d}/${e.name}` : e.name, area)), e.isDir ? 'folder' : 'file',
                                 e.isDir || e.bytes == null ? null : Number(e.bytes)]),
               { sort: 2, empty: `${where} is empty.` });
      const n = entries.filter(e => !e.isDir);
      io.out(`\n${n.length} file(s), ${entries.length - n.length} folder(s), ${size(n.reduce((a, e) => a + (e.bytes || 0), 0))}` +
             ` in ${where}`);
    },

    // Every name the cache knows that contains `text`. Without --fresh nothing is fetched, so
    // what has not been read is not searched, and the answer says how much that is.
    async find([text], opts, io) {
      const q = String(text).toLowerCase();
      const has = s => String(s || '').toLowerCase().includes(q);
      const rows = [];
      if (opts.fresh) await readListings(opts, io);
      // The cache's one walk (onelake.js cached.all), as the editor's catalog reads it.
      const all = await walkCached(onelake.cached);
      if (!all) throw Object.assign(new Error(`${IN_TREE.workspaces[0]} is not cached yet — ${IN_TREE.workspaces[1]}`), { notCached: true, retry: 'ls --fresh' });
      if (!opts.fresh) opts.seen.push(all.at);
      const unseen = all.unseen;
      let noColumns = 0;
      for (const { name: w, items, models } of all.workspaces) {
        if (has(w)) rows.push(['workspace', '', w]);
        for (const it of items) {
          if (has(it.name)) rows.push([it.kind.toLowerCase(), w, it.name]);
          for (const t of it.tables || []) {
            const tn = t.schema ? `${t.schema}.${t.table}` : t.table;
            if (has(t.table)) rows.push([t.meta && t.meta.notValid ? 'not a valid table' : 'table', `${w}/${it.name}`, tn]);
            if (!t.meta) noColumns++;
            for (const f of (t.meta && t.meta.schemaFields) || []) {
              if (has(f.name)) rows.push(['column', `${w}/${it.name} ${tn}`, `${f.name} (${f.type})`]);
            }
          }
        }
        for (const m of models) {
          if (has(m.name) || has(m.description)) rows.push(['semantic model', w, m.name]);
          const path = modelPath(w, m.name);
          const b = await exists(path) ? await modelSummary(path) : null;
          for (const t of (b && b.tables) || []) {
            const where = `${w}/${m.name}`;
            if (has(t.name)) rows.push(['model table', where, t.name]);
            for (const c of t.columns) if (has(c)) rows.push(['model column', where, `${t.name}[${c}]`]);
            for (const x of t.measures) if (has(x)) rows.push(['measure', where, `[${x}] in ${t.name}`]);
          }
        }
      }
      io.table([col('kind'), col('where'), col('name')], rows, { sort: 3, empty: `Nothing cached contains "${text}".`,
        foot: (total, shown) => `\n${total} match(es)` + (total > shown ? `, first ${shown} shown` : '') });
      const gaps = [unseen.workspaces && `the items of ${unseen.workspaces} workspace(s)`,
                    unseen.items && `the tables of ${unseen.items} item(s)`].filter(Boolean);
      if (gaps.length) {
        io.incomplete();
        io.note(`not searched, not cached yet: ${gaps.join(' and ')}${opts.fresh ? '' : ' — add --fresh to read them now'}`);
      }
      if (noColumns) {
        io.incomplete();
        io.note(`searched by name only, their columns not read yet: ${noColumns} table(s) — ` +
                '`table <ws> <item> <schema.table> --fresh` reads one');
      }
    },

    // Every workspace's semantic models, or one workspace's, counted.
    async models([ws], opts, io) {
      const rows = [];
      const gaps = await eachWorkspace(ws, opts, async w => {
        for (const m of await look('models', [w], opts)) {
          // A downloaded model says what is in it, from its file on disk.
          const path = modelPath(w, m.name);
          const b = await exists(path) ? await modelSummary(path) : null;
          if (opts.downloaded && !b) continue;
          rows.push([w, m.name, !!b, isStaging(m.name), b ? b.tables.length : null, b ? b.measures : null, m.description]);
        }
      }, io);
      const n = new Set(rows.map(r => r[0])).size;
      const what = opts.downloaded ? 'downloaded semantic model' : 'semantic model';
      io.table([col('workspace'), col('semantic_model', 'text', 'semantic model'), COLS.downloaded, COLS.staging, col('tables', 'integer'),
                col('measures', 'integer'), col('description')], rows, { sort: 2, empty: `No ${what}s.` });
      io.out(`\n${rows.length} ${what}(s) in ${n} workspace(s)${shortfall(gaps)}`);
    },

    // Every workspace's lakehouses and warehouses, or one workspace's, counted by kind.
    async items([ws], opts, io) {
      const rows = [];
      const gaps = await eachWorkspace(ws, opts, async w => {
        for (const i of await look('items', [w], opts)) rows.push([w, i.name, kindLabel(i.kind), isStaging(i.name)]);
      }, io);
      io.table([col('workspace'), col('item'), col('kind'), COLS.staging], rows, { sort: 2, empty: 'No lakehouses or warehouses.' });
      const kinds = new Map();
      for (const r of [...rows].sort(byColumns(3))) kinds.set(r[2], (kinds.get(r[2]) || 0) + 1);
      io.out(`\n${rows.length} item(s): ${[...kinds].map(([k, c]) => `${c} ${k}`).join(', ') || 'none'}${shortfall(gaps)}`);
    },

    async table([ws, item, name], opts, io) {
      const lh = await itemOf(ws, item, await look('items', [ws], opts));
      const t = await tableOf(lh, name);
      let m;
      if (opts.fresh) m = await readNow({ kind: 'table', ...lh, ...t }, { onWait: io.note, signal: opts.signal });
      else {
        const e = await onelake.cached.table(lh, t);
        if (!e) {
          // Listed with its metadata not read is not cached. Not in a listing we hold is a no.
          const listed = await onelake.cached.tables(lh);
          if (listed && !tablesNamed(listed.value, name).length) {
            throw noSuch('table', name, `${lh.workspace}/${lh.item}`, listed.value.map(nameOfTable), listed.at);
          }
          throw notCached(...IN_TREE.table(lh, t));
        }
        if (e.value.notValid) throw new Error(e.value.notValid);
        opts.seen.push(e.at);
        m = { ...e.value, at: e.at, cached: true };
      }
      const s = m.stats || {};
      const num = v => (v == null ? null : Number(v));
      io.data({ rows: num(m.totalRecords), dataFiles: num(s.totalDataFiles), deleteFiles: num(s.totalDeleteFiles),
                bytes: num(s.totalFilesSize), lastWrite: iso(s.snapshotTs), partitionedBy: s.partitionColumns || [],
                lastOperation: s.operation || null, snapshots: num(s.snapshotCount), compression: s.codec || null,
                icebergFormat: num(s.formatVersion), metadataAsOf: iso(m.at), cached: !!m.cached });
      io.out(mdTable(['', ''], [
        ['rows', count(m.totalRecords)], ['data files', count(s.totalDataFiles)], ['delete files', count(s.totalDeleteFiles)],
        ['size (bytes)', count(s.totalFilesSize)], ['last write', s.snapshotTs ? new Date(s.snapshotTs).toISOString() : '—'],
        ['partitioned by', (s.partitionColumns || []).join(', ') || 'none'],
        ['last operation', s.operation || '—'], ['snapshots', count(s.snapshotCount)],
        ['compression', s.codec || '—'], ['Iceberg format', s.formatVersion != null ? `v${s.formatVersion}` : '—'],
        ['metadata as of', new Date(m.at).toISOString() + (m.cached ? ' (cached)' : '')],
      ]));
      io.out('');
      io.table([col('column'), col('type')], (m.schemaFields || []).map(f => [f.name, f.type]), { limit: Infinity });
    },

    // Each table's file layout and findings, from what the lake holds here: no OneLake request (health.js).
    async health([ws, item], opts, io) {
      const lh = await itemOf(ws, item, await look('items', [ws], opts));
      const listed = await onelake.cached.tables(lh);
      if (!listed) throw notCached(...IN_TREE.tables(lh));
      const eng = await engine();
      const rows = await lakehouseHealth({
        tables: listed.value,
        metaOf: async t => { const e = await onelake.cached.table(lh, t); return e ? e.value : null; },
        lakeName: meta => eng.lakeName({ deltaTable: deltaTableOf(meta), metadataLocation: meta.metadataLocation }),
        run: sql => eng.agentQuery(sql, { signal: opts.signal, used: false }),
      });
      const MB = 1024 * 1024;
      io.data({ tables: rows.map(r => ({ table: r.schema ? `${r.schema}.${r.table}` : r.table, sqlName: sqlNameOf(lh, r), read: r.inLake,
        ...(r.inLake ? { files: r.facts.files, bytes: r.facts.bytes, rows: r.facts.records, deletedRows: r.facts.deleted,
          filesHere: r.facts.here, footers: r.facts.footers, findings: r.findings } : {}) })) });
      io.table([col('table'), col('finding'), col('files', 'integer'), col('avg_file_mb', 'number', 'avg file (MB)'),
                col('deleted_pct', 'number', 'deleted %'), col('action')],
        rows.map(r => {
          const label = r.schema ? `${r.schema}.${r.table}` : r.table;
          if (!r.inLake) return [label, 'not read', null, null, null, ''];
          const f = r.facts, x = r.findings;
          return [label, x.map(y => y.finding).join(', ') || '—', f.files, f.files ? Math.round(10 * f.bytes / f.files / MB) / 10 : null,
                  f.records ? Math.round(1000 * f.deleted / f.records) / 10 : null, [...new Set(x.map(y => y.action))].join('; ')];
        }));
    },

    // Whether a table is there, from the listings alone, so it needs no table's metadata. A no comes
    // only from a listing that was read: what was never read is not cached, never a false no.
    async exists([ws, item, name], opts, io) {
      const known = await onelake.cached.workspaces();
      const workspace = known && known.value.find(w => w.toLowerCase() === ws.toLowerCase());
      if (known && !workspace && !opts.fresh) throw noSuch('workspace', ws, 'this tenant', known.value, known.at);
      const w = workspace || ws;
      const items = await listing('items', [w], opts);
      if (!items) throw notCached(...IN_TREE.items(w));
      const hit = namedItem(items.value, item);
      if (!hit) throw noSuch('item', item, w, items.value.map(i => i.name), items.at);
      const lh = { workspace: w, item: hit.name };
      const tables = await listing('tables', [lh], opts);
      if (!tables) throw notCached(...IN_TREE.tables(lh));
      const listed = tablesNamed(tables.value, name);
      if (!listed.length) throw noSuch('table', name, `${w}/${hit.name}`, tables.value.map(nameOfTable), tables.at);
      // Listed, and found to be a folder with no table in it, once its metadata was read.
      const why = await Promise.all(listed.map(t => onelake.cached.table(lh, t).then(e => (e && e.value.notValid) || null)));
      const hits = listed.filter((t, i) => !why[i]);
      if (!hits.length) throw Object.assign(new Error(why[0]), { detail: { exists: false, notValid: true, closest: [], listingAsOf: iso(tables.at) } });
      if (!opts.fresh) opts.seen.push(tables.at);
      const named = hits.map(nameOfTable);
      io.data({ exists: true, workspace: w, item: hit.name, tables: named, sqlNames: hits.map(t => sqlNameOf(lh, t)), listingAsOf: iso(tables.at) });
      io.out(`yes: ${named.join(', ')} in ${w}/${hit.name}, as of ${ago(tables.at)}`);
    },

    async model([ws, name], opts, io) {
      const { fresh } = opts;
      let path = modelPath(ws, name);
      // A model not downloaded yet is an export from Fabric: only when asked for.
      if (!fresh && !await exists(path)) {
        throw Object.assign(new Error(`${ws}/${name} is not downloaded yet — open it in the OneLake Studio tree, ` +
          'or add --fresh to export it from Fabric now'), { notCached: true });
      }
      if (fresh) {
        if (!fetchModel) throw new Error('semantic models cannot be downloaded here');
        const m = await modelOf(ws, name, opts);
        io.note(`downloading ${ws}/${m.name} from Fabric…`);
        ({ path } = await fetchModel({ workspace: ws, model: m.name, modelId: m.id }));
        name = m.name;
      }
      const { semantic, compiler } = await modules();
      await syncViews(io.note);
      const text = await fsp.readFile(path, 'utf8');
      // Named by its workspace and its own name: ws.model_semanticmodel.
      const m = await semantic.registerModel(path.split(/[\\/]/).pop(), text, compiler, ws, name);
      // Kept as a semantic view, as the panel keeps a model it opens.
      await semviews.put(m.view, path, ws);
      defined.add(m.name.toLowerCase());
      io.data({ name: m.name, workspace: ws, model: name, path, directLake: m.directLake, example: m.sample });
      io.out(`# ${m.name} — semantic view of ${ws}/${name}, from ${path}\n`);
      io.out(`Query it as \`FROM ${m.name}\`; a measure is \`AGG("name")\`. Direct Lake tables: ${m.directLake}.\n`);
      // As dax-sql reads them (describe()): each side with its cardinality.
      const rels = (m.exploreCompiler.describe().relationships || []).map(r =>
        [`${r.from.table}[${r.from.column}]`, r.fromCardinality, `${r.to.table}[${r.to.column}]`, r.toCardinality, r.active !== false]);
      if (rels.length) {
        io.table([col('from', 'text'), col('from_cardinality', 'text', 'from is'), col('to', 'text'), col('to_cardinality', 'text', 'to is'),
                  col('active', 'boolean', '', v => (v ? '' : 'inactive'))],
                 rels, { name: 'relationships', limit: Infinity });
        io.out('');
      }
      // dax-sql's own listings, trimmed to what reads well.
      const eng = await engine();
      const show = async (section, q, cols) => {
        const res = await eng.agentQuery((await semantic.statement(q, compiler)).sql, { signal: opts.signal });
        result({ ...res, fields: res.fields.filter(f => cols.includes(f.name)) }, io, { name: section, limit: Infinity });
      };
      io.out('## Dimensions\n');
      await show('dimensions', `SHOW SEMANTIC DIMENSIONS IN ${m.name}`, ['table_name', 'name', 'data_type', 'hidden']);
      io.out('\n## Metrics\n');
      await show('metrics', `SHOW SEMANTIC METRICS IN ${m.name}`, ['table_name', 'name', 'data_type', 'expression', 'format_string']);
      // The raw tables, as the engine names them: SQL that names one reads it as stored —
      // to check a measure against its fact table, with no lookup of which lakehouse it is.
      const raw = semantic.lakeTablesOf(m.name);
      if (raw.length) {
        io.out('\n## Raw tables\n');
        io.table([col('model_table', 'text', 'model table'), col('sql_name', 'text', 'in sql (raw, as stored)'),
                  col('onelake', 'text', 'OneLake (workspace/item)')],
                 // By GUIDs, or by name for a table the model names item.schema.table (in its own workspace).
                 raw.map(r => [r.table, r.ident, `${r.lh ? `${r.lh.workspace}/${r.lh.item}` : `${ws}/${r.item}`} ${r.schema}.${r.entity}`]),
                 { name: 'rawTables', limit: Infinity });
      }
      io.out(`\nExample:\n\n${m.sample}`);
    },

    async sql([all], opts, io) {
      const { semantic, compiler, paths } = await modules();
      // Every kept model is compiled for that, so only a statement that can name one waits for it, as in a tab.
      if (/semantic/i.test(all)) await syncViews(io.note);
      const t0 = Date.now();
      // A semantic model it names that is not a view yet: opened (its local copy, read from
      // Fabric the first time) and kept, as the panel does.
      const compiled = async text => {
        for (const ref of await semantic.unopenedModels(text, compiler)) {
          if (!openModel) throw new Error('semantic models cannot be opened here');
          const v = await openModel(ref);
          const m = await semantic.defineView(v.name, v.path, v.text, 'replace', compiler, v.schema, v.lakehouse || null);
          defined.add(m.name.toLowerCase());
        }
        // Lazy per-query factsCheck (touched tables only), tableRows hints, and 2-stage dimension key probes.
        const eng = await engine();
        const snapshots = names => (eng.tableMeta ? eng.tableMeta(names)
          : eng.tableSnapshots ? eng.tableSnapshots(names) : names.map(() => null));
        return semantic.statement(text, compiler, {
          run: q => eng.agentQuery(q, { signal: opts.signal, used: false }),
          snapshots,
        });
      };
      // Several statements run in turn, in order, and the first that fails stops them. Each one before the last
      // says what it did as a note; the last one's answer is the answer.
      const parts = statementsOf(all);
      const text = parts.length ? parts[parts.length - 1] : all;
      // A USE holds for the statements after it, as in a tab.
      const namespace = { value: null };
      for (let i = 0; i < parts.length - 1; i++) {
        try {
          const st = await compiled(parts[i]);
          const res = await (await engine()).agentQuery(st ? st.sql : parts[i], { signal: opts.signal, fresh: !!opts.fresh, namespace });
          const n = res.numRows != null ? res.numRows : (res.rows || []).length;
          io.note(`${i + 1}/${parts.length}: ${n.toLocaleString('en')} row(s)`);
        } catch (e) {
          if (e && typeof e === 'object') e.message = `statement ${i + 1} of ${parts.length}: ${e.message}`;
          throw e;
        }
      }
      const st = await compiled(text);
      const run = st ? st.sql : text;
      if (st && opts.showSql) {
        const shown = st.compiled ?? st.sql;
        io.data({ sql: shown });
        // Never into a --csv that will be parsed.
        if (opts.csv) io.note(shown); else io.out(`${fence('sql', shown)}\n`);
      }
      // Tables are named workspace.lakehouse.schema.table (`ls <ws> <item>` prints them), and
      // the engine opens each one a statement names as it runs it — a model's compiled SQL
      // names its Direct Lake tables the same way.
      // SHOW ALL TABLES holds every column of every table, too much for an agent's context: Markdown
      // asks how many, and --csv and --json keep the columns.
      const counted = !opts.csv && !opts.json && isShowAllTables(run);
      const res = await (await engine()).agentQuery(counted ? ALL_TABLES_COUNTED : run, { signal: opts.signal, fresh: !!opts.fresh, namespace });
      // cachedAt: when the oldest table it read was last read from OneLake.
      if (Number.isFinite(res.asOf)) {
        io.seen(res.asOf);
        const age = paths.ageNote(res.asOf);
        if (age) io.note(`${age}: --fresh reads them from OneLake first`);
      }
      // A --csv is everything it says it is: rows it would have to leave out fail it, since
      // nothing in a CSV can say so. --limit, or an aggregate, is what asks for less.
      const total = res.numRows != null ? res.numRows : res.rows.length;
      if (opts.csv && total > res.rows.length && !(opts.explicitLimit <= res.rows.length)) {
        throw new Error(`${total.toLocaleString('en')} rows, and a query keeps ${res.rows.length.toLocaleString('en')}: ` +
          'aggregate it, or ask for fewer with --limit');
      }
      result(res, io, { column: sqlCol });
      if (counted) io.out('\nEach table\'s column names and types: --json, --csv, or `table <ws> <item> <schema.table>`');
      io.note(`${((Date.now() - t0) / 1000).toFixed(1)}s`);
    },

  };

  // An engine result, as one table: `numRows` is how many there were, whatever came back.
  function result(res, io, { name, limit, column = col } = {}) {
    io.table(res.fields.map(f => column(f.name, f.type)), res.rows.map(r => res.fields.map(f => r[f.name])), {
      name, limit, total: res.numRows != null ? res.numRows : res.rows.length,
      foot: (total, shown) => `\n${total.toLocaleString('en')} row(s)` + (total > shown ? `, first ${shown} shown` : ''),
    });
  }

  const usage = message => Object.assign(new Error(message), { usage: true });
  const unavailable = message => Object.assign(new Error(message), { unavailable: true });
  const exitOf = e => (e.usage ? EXIT.USAGE : e.unavailable || e.status === 401 ? EXIT.UNAVAILABLE
    : e.notCached || e.offline ? EXIT.NOT_CACHED : EXIT.FAILED);

  // One answer, written out once as Markdown, CSV or JSON, from the same raw tables. Nothing
  // reaches stdout until the command is done: a failure leaves none of it there.
  function createAnswer(command, { format, limit, explicitLimit }) {
    const parts = [];           // a line of prose, or a { table }
    const notes = [];
    const data = {};
    let complete = true, cachedAt = null;

    function written(t) {
      const max = format === 'csv' ? (explicitLimit ?? Infinity) : Math.min(t.limit ?? limit, explicitLimit ?? Infinity);
      const rows = t.sort ? [...t.rows].sort(byColumns(t.sort)) : t.rows;
      const shown = rows.slice(0, max);
      const total = t.total ?? rows.length;
      return { ...t, shown, total, truncated: total > shown.length };
    }
    function markdown(t) {
      const lines = [];
      if (t.rows.length || !t.empty) {
        const show = c => v => (c.show ? c.show(v) : v);
        lines.push(mdTable(t.cols.map(c => c.label), t.shown.map(r => r.map((v, i) => show(t.cols[i])(v)))));
      } else lines.push(t.empty);
      if (t.foot) lines.push(t.foot(t.total, t.shown.length));
      else if (t.truncated) lines.push(`\n(first ${t.shown.length} of ${t.total} shown — --limit N for more, --csv for all)`);
      return lines.join('\n');
    }
    const asJson = t => ({ columns: t.cols.map(c => ({ name: c.name, type: c.type })), rows: t.shown, total: t.total, truncated: t.truncated });

    return {
      out: s => parts.push(String(s)),
      note: s => notes.push(String(s)),
      table: (cols, rows, o = {}) => parts.push({ table: { cols, rows, ...o } }),
      data: o => Object.assign(data, o),
      incomplete: () => { complete = false; },
      seen: at => { cachedAt = iso(at); },
      done() {
        const tables = parts.filter(p => p.table).map(p => written(p.table));
        if (format === 'json') {
          const one = tables.length === 1 && !tables[0].name ? asJson(tables[0]) : {};
          const named = tables.filter(t => t.name);
          const body = { ok: true, command, ...one,
            ...(named.length ? { tables: Object.fromEntries(named.map(t => [t.name, asJson(t)])) } : {}),
            ...(Object.keys(data).length ? { data } : {}),
            truncated: tables.some(t => t.truncated), complete, cachedAt, notes };
          return { out: JSON.stringify(body), err: '', code: EXIT.OK };
        }
        if (format === 'csv') {
          const t = tables[0];
          if (t.truncated) notes.push(`first ${t.shown.length} of ${t.total} row(s) — --limit`);
          return { out: csvOf(t.cols.map(c => c.name), t.shown), err: notes.join('\n'), code: EXIT.OK };
        }
        let i = 0;
        const lines = parts.map(p => (p.table ? markdown(tables[i++]) : p));
        return { out: lines.join('\n'), err: notes.join('\n'), code: EXIT.OK };
      },
      failed(e) {
        const message = (e && e.message) || String(e);
        const code = exitOf(e || {});
        const retry = code === EXIT.NOT_CACHED && !e.offline ? (e.retry || '--fresh') : undefined;
        const hint = e && e.status === 401 ? ` — ${SIGN_IN_TO_FABRIC}` : '';
        if (format === 'json') return { out: failureJson(code, message + hint, { retry, notes, detail: e && e.detail }), err: '', code };
        return { out: '', err: [...notes, `error: ${message}${hint}`].join('\n'), code };
      },
    };
  }

  /** One request: { args: [command, ...], opts } -> { out, err, code }. `signal`: stop asking. */
  async function run({ args = [], opts = {} } = {}, { signal } = {}) {
    const [name, ...rest] = Array.isArray(args) ? args.map(String) : [];
    const format = opts.json ? 'json' : opts.csv ? 'csv' : 'md';
    const explicitLimit = opts.limit != null && Number(opts.limit) > 0 ? Number(opts.limit) : undefined;
    const answer = createAnswer(name, { format, limit: explicitLimit ?? 100, explicitLimit });
    const seen = [];   // when each cached answer was stored (look())
    try {
      const wrong = checkRequest({ args, opts });
      if (wrong) throw usage(wrong);
      // Whether a window is signed in is one of the things these two are asked to find out.
      if (!signedIn() && name !== 'status' && name !== 'log') throw unavailable('OneLake Studio is not signed in — sign in from its view in VS Code, or run this command line\'s signin.');
      if (opts.fresh && offlineReason()) throw offlineError(offlineReason(), 'An answer newer than the cache');
      await commands[name](rest, {
        fresh: !!opts.fresh, csv: !!opts.csv, json: !!opts.json,
        explicitLimit, showSql: !!opts.showSql, downloaded: !!opts.downloaded, set: opts.set, seen, signal,
      }, answer);
      // An answer off disk says how old it is: the oldest listing it was made of.
      if (seen.length) {
        const oldest = Math.min(...seen);
        answer.seen(oldest);
        answer.note(`from the cache, as of ${ago(oldest)} — ${offlineReason() ? `offline: ${offlineReason()}` : '--fresh reads OneLake/Fabric again'}`);
      }
      return answer.done();
    } catch (e) {
      return answer.failed(e);
    }
  }

  // modules(): the compiler, for the extension's own uses of it too (its tree's names, its models).

  // A model by its SQL name, defined here as a view: wherever its view says, a local copy or a file in a
  // lakehouse's Files/. One whose text changed is defined again. Answers its view's SQL name.
  const modelsRead = new Map();   // lower-cased SQL name -> { text, sqlName }
  async function modelView(catalog) {
    const { semantic, compiler } = await modules();
    const ref = semantic.modelNameParts(catalog);
    if (!ref) throw new Error(`${catalog} does not name a semantic model`);
    let view = await semviews.text(ref.model, ref.workspace);
    // A view whose file is gone for good (deleted or moved, a model file once opened under this name): forgotten,
    // and the model's own local copy read in its place. One that can't be read now (offline, say) is said.
    if (view && view.error && GONE.test(view.error)) {
      await semviews.forget(ref.model, ref.workspace);
      view = null;
    }
    if (view && view.error) throw new Error(`${catalog} could not be read: ${view.error}`);
    const path = view ? view.path : modelPath(ref.workspace, ref.model);
    if (!view && !await exists(path)) throw new Error(`${catalog} is not on this machine: open it in OneLake Studio first`);
    const text = view ? view.text : await fsp.readFile(path, 'utf8');
    const key = catalog.toLowerCase();
    const kept = modelsRead.get(key);
    if (kept && kept.text === text && semantic.hasView(semantic.modelKey(ref.workspace, ref.model))) return kept.sqlName;
    const m = await semantic.registerModel(path.split(/[\\/]/).pop(), text, compiler, ref.workspace, ref.model,
                                           view ? view.lakehouse || null : null);
    if (!view) await semviews.put(m.view, path, ref.workspace);
    defined.add(m.name.toLowerCase());
    modelsRead.set(key, { text, sqlName: m.name });
    return m.name;
  }

  // Keep offline (modeldata.js): the tables a model reads, by their SQL names.
  async function modelTables(catalog) {
    const { semantic } = await modules();
    const sqlName = await modelView(catalog);
    return semantic.lakeTablesOf(sqlName).map(t => t.ident);
  }

  return { run, modules, modelTables };
}

module.exports = { createAgent };
