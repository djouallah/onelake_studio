// =============================================================================
// semantic.js — semantic views: Power BI models (.bim, or Ossie .yaml) that SQL can name
// =============================================================================
// The statements and the compiling are dax-sql's, vendored at the pin in core/vendored.js —
// its createViews() is the one implementation of
//
//   SHOW SEMANTIC VIEWS | SHOW SEMANTIC DIMENSIONS IN … [FOR METRIC m] | SHOW SEMANTIC METRICS IN …
//   DESCRIBE ws.sales_semanticmodel
//   SELECT dim.Region, AGG("Sales") FROM ws.sales_semanticmodel GROUP BY ALL    (AGG(m) is measure m)
//
// and nothing here re-implements any of it. A model is TMSL (a .bim) or an Apache Ossie model
// whose metrics are DAX (a .yaml or .yml): dax-sql's formats/ossie.js turns the latter into the
// .bim it stands for, and from there the two are one. What is this extension's: reading a Direct Lake
// model's tables from OneLake — each table's expression names a workspace and an item by GUID,
// the host names them (setTableNamer) and the compiled SQL reads each by its SQL name,
// ws.lakehouse.schema.table, the one any query writes — and where views are kept
// (the extension host, per account: core/models/semviews.js). This module is shared by the panel and
// the host's command line (cli/agent.js); `modules` lets the host hand in the compiler.
// =============================================================================
import { PINS, npmFile, npmEsm } from "./cdn.js";
import { quoteIdent, sqlStr, sqlPart, stripBom, basename } from "./paths.js";
import { EXPLORE_CASTS, withSource } from "./explore/query.js";

const lc = s => String(s).toLowerCase();

// A model's SQL name is <workspace>.<model>_semanticmodel, its kind after its name as an item's
// is, and nothing shorter (core/names.js modelSqlName). The engine lists it in its own catalog,
// onelake, where dax-sql keeps the view: dax-sql reaches a view by db.schema.name alone, so a
// statement's two-part model names are read in that catalog (createViews' db).
export const MODEL_KIND = "semanticmodel";
const MODEL_DB = "onelake";
const SUFFIX = `_${MODEL_KIND}`;
const viewName = model => `${model}${SUFFIX}`;
// The model a view's name is: "nem_semanticmodel" -> "nem", null for one that is not a model's.
const modelOf = view => (lc(view).endsWith(SUFFIX) && view.length > SUFFIX.length ? String(view).slice(0, -SUFFIX.length) : null);
export const modelSqlName = (workspace, name) => [workspace, viewName(name)].map(sqlPart).join(".");
// A model's view, as hasView and the like take it.
export const modelKey = (workspace, model) => [MODEL_DB, workspace, viewName(model)];
const fullName = v => [v.schema, v.name].map(sqlPart).join(".");

let modulesP = null;
function compilerModules() {
  modulesP = modulesP || Promise.all([
    import(npmFile(PINS.daxSql, "src/index.js")),
    import(npmFile(PINS.daxSql, "formats/tmsl.js")),
    import(npmFile(PINS.daxSql, "formats/ossie.js")),
    import(npmFile(PINS.daxSql, "formats/model.js")),
    import(npmFile(PINS.daxSql, "formats/tmdl.js")),
    import(npmEsm(PINS.yaml)),
  ]).then(([c, t, o, m, d, y]) => compilerBundle(c, t, o, m, d, y))
    .catch(e => { modulesP = null; throw new Error(`Could not load the DAX compiler: ${e.message}`); });
  return modulesP;
}

// What this module uses of dax-sql (and the YAML parser), from its modules as loaded: the panel's
// (compilerModules) and the command line's (cli/agent.js) alike. The readers of model files are all dax-sql's.
export function compilerBundle(c, t, o, m, d, y) {
  return {
    createCompiler: c.createCompiler, createViews: c.createViews, nameParts: c.nameParts, tmslToModel: t.tmslToModel,
    directLakeTables: t.directLakeTables, unplacedTables: t.unplacedTables, storageMode: t.storageMode,
    ossieToTmsl: o.ossieToTmsl, tmslToOssie: o.tmslToOssie, ossieSources: o.ossieSources, tmslType: o.tmslType,
    fabricRefusals: o.fabricRefusals, OSSIE: o.OSSIE,
    readModel: m.readModel, formatOf: m.formatOf, tmdlToTmsl: d.tmdlToTmsl,
    parseYaml: y.parse, parseDocument: y.parseDocument, stringifyYaml: y.stringify,
  };
}

// 2-stage key probe and cardinality thresholds (matching dax-sql-duckdb).
const PROBE_MAX_KEYS = 1000;
const PROBE_MAX_TABLE_ROWS = 250_000;
const PROBE_MAX_RANGE_ROWS = 1_000_000;
const PROBE_CACHE_LIMIT = 2000;
const RANGE_PROBE_TYPES = new Set(["int", "double", "decimal", "date", "datetime"]);

const makeState = () => ({
  facts: { orphans: {}, trailingSpaces: {} },
  // Fact key -> lower-cased model table names it depends on (for targeted per-table invalidation).
  factDeps: { orphans: {}, trailingSpaces: {} },
  // Per-table DuckLake snapshot (number | null) and approximate live row count (number | null).
  at: new Map(),
  rows: new Map(),
  // Tables checked for trailingSpaces and table pairs checked for orphans at their current snapshots.
  checkedTables: new Set(),
  checkedPairs: new Set(),
  // Cached 2-stage key probe answers: probe key -> Array | { min, max, hasNull, count } | { skip: true }.
  probes: new Map(),
});

const pairKey = (a, b) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

// Pure fact tables (on the many side of a relationship and not on the one side of any relationship):
// key probes touching a pure fact table are skipped so probing never scans large fact tables.
function pureFactTables(model) {
  const ones = new Set(), manys = new Set();
  for (const t of model.tables.values()) {
    for (const { one, many } of model.oneSides(t)) {
      ones.add(one.table);
      manys.add(many.table);
    }
  }
  const out = new Set();
  for (const t of manys) {
    if (ones.has(t) || t.calc || t.calcGroup) continue;
    out.add(lc(t.name));
  }
  return out;
}

// Clear dax-sql's compiled SQL cache and rebuild padded-scan metadata from our live callbacks
// without rebuilding Model.
function syncCompilers(rec) {
  const empty = { trailingSpaces: {} };
  if (rec.compiler?.setFacts) rec.compiler.setFacts(empty);
  if (rec.exploreCompiler?.setFacts) rec.exploreCompiler.setFacts(empty);
}

// Parse either tableMeta ({ snap, rows } | null) or legacy tableSnapshots (number | null).
function parseMeta(v) {
  if (v == null) return { snap: null, rows: null };
  if (typeof v === "object") {
    const snap = v.snap == null ? null : Number(v.snap);
    const rows = v.rows != null && Number.isFinite(Number(v.rows)) && Number(v.rows) >= 0 ? Number(v.rows) : null;
    return { snap: Number.isFinite(snap) ? snap : null, rows };
  }
  const snap = Number(v);
  return { snap: Number.isFinite(snap) ? snap : null, rows: null };
}

// Whether `sqlLower` mentions a physical SQL table identifier `identLower` at identifier boundaries.
const IDENT_CH = /[A-Za-z0-9_$\u00C0-\uFFFF]/;
function sqlMentionsIdent(sqlLower, identLower) {
  if (!identLower) return false;
  const startsWord = IDENT_CH.test(identLower[0]);
  const endsWord = IDENT_CH.test(identLower[identLower.length - 1]);
  for (let at = sqlLower.indexOf(identLower); at >= 0; at = sqlLower.indexOf(identLower, at + 1)) {
    const before = at > 0 ? sqlLower[at - 1] : "";
    const after = at + identLower.length < sqlLower.length ? sqlLower[at + identLower.length] : "";
    if (startsWord && (IDENT_CH.test(before) || before === ".")) continue;
    if (endsWord && (IDENT_CH.test(after) || after === ".")) continue;
    if (!startsWord && before === '"') continue;
    if (!endsWord && (after === '"' || after === ".")) continue;
    return true;
  }
  return false;
}

// Which model tables (`tables`: Map<lcTableName, sqlIdent>) appear in a compiled SQL string.
function tablesInSql(sql, tables) {
  const out = new Set();
  const low = lc(sql);
  for (const [table, ident] of tables) {
    if (sqlMentionsIdent(low, lc(ident))) out.add(table);
  }
  return out;
}

// Normalize a probe value returned over JSON/IPC into the JS type dax-sql's probes.js expects.
function normalizeProbeValue(v, type) {
  if (v === null || v === undefined) return null;
  if (type === "int") {
    if (typeof v === "bigint") return v;
    if (typeof v === "number") return Number.isInteger(v) && Number.isSafeInteger(v) ? v : null;
    if (typeof v === "string" && /^-?\d+$/.test(v.trim())) {
      const n = Number(v);
      return Number.isSafeInteger(n) ? n : BigInt(v.trim());
    }
    return null;
  }
  if (type === "double" || type === "decimal") {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? n : null;
  }
  if (type === "bool") return typeof v === "boolean" ? v : Boolean(v);
  if (type === "date" || type === "datetime") return v instanceof Date ? v.toISOString() : String(v);
  return String(v);
}

// The views (dax-sql's registry) and, per view, its Direct Lake tables.
let mods = null, views = null;
// The host hands its modules in before it reads a model (the readers below need them); ready() too.
export const useModules = m => { mods = mods || m; };
const need = () => {
  if (!mods) throw new Error("the DAX compiler is not loaded yet");
  return mods;
};
const lakes = new Map();   // lower-cased view name -> directLakeTables()
// What the data says of each view's model (takeStats / probes), by its lower-cased fullName.
const stats = new Map();
async function ready(modules) {
  if (!views) {
    mods = modules || mods || await compilerModules();
    // A statement reaches a model by its whole name alone (NAMING.md): `FROM nem` is not a model. `db`: a model's
    // name as SQL writes it, ws.model_semanticmodel, is read in the engine's catalog, where the views are.
    views = mods.createViews({ fullNames: true, db: MODEL_DB });
  }
  return mods;
}

// A view's default name: its file's, up to its first dot, as an identifier SQL writes bare.
export function modelName(fileName) {
  const stem = basename(String(fileName)).replace(/\..*$/, "");
  let name = stem.replace(/[^A-Za-z0-9_]/g, "_") || "model";
  if (/^\d/.test(name)) name = "_" + name;
  return name;
}

// The Ossie SQL dialect of the spec dax-sql reads (OSSIE.dialects.standard): Model's YAML sets any other apart.
// null until dax-sql is loaded.
export const ossieStandard = () => (mods && mods.OSSIE ? mods.OSSIE.dialects.standard : null);

// What Fabric's Publish refuses in a view's YAML as it is shown, line index -> why: dax-sql's fabricRefusals says
// where in each file's document ([file, path]), and the YAML parser says which lines that is. `files`: [{ path, text,
// offset }], `offset` the line the file's text starts at in what is shown. A text that is not YAML yet (typing)
// refuses nothing: Save says why it doesn't open.
export function publishRefusalLines(files) {
  const out = new Map();
  if (!mods || !mods.fabricRefusals) return out;
  const docs = new Map();
  try {
    for (const f of files) docs.set(String(f.path), { f, doc: mods.parseDocument(stripBom(f.text)) });
    if ([...docs.values()].some(({ doc }) => doc.errors.length)) return out;
    const refusals = mods.fabricRefusals(Object.fromEntries([...docs].map(([p, { doc }]) => [p, doc.toJS()])));
    for (const r of refusals) {
      const at = docs.get(String(r.file)) || (docs.size === 1 ? [...docs.values()][0] : null);
      if (!at) continue;
      for (const line of linesAt(at.doc, stripBom(at.f.text), r.path || [])) {
        const i = line + (at.f.offset || 0);
        if (!out.has(i)) out.set(i, r.why);
      }
    }
  } catch (e) {
    console.warn(`[semantic] what Publish refuses could not be read: ${e.message}`);
  }
  return out;
}
// The lines a path of a YAML document covers: its key's line, and its value's lines.
function linesAt(doc, text, path) {
  const lineOf = offset => text.slice(0, offset).split("\n").length - 1;
  const out = [];
  const last = path[path.length - 1];
  if (typeof last === "string") {
    const parent = path.length > 1 ? doc.getIn(path.slice(0, -1), true) : doc.contents;
    const pair = parent && Array.isArray(parent.items) ? parent.items.find(p => p && p.key && (p.key.value ?? p.key) === last) : null;
    if (pair && pair.key && pair.key.range) out.push(lineOf(pair.key.range[0]));
  }
  const node = path.length ? doc.getIn(path, true) : doc.contents;
  if (node && node.range) {
    const a = lineOf(node.range[0]), b = lineOf(Math.max(node.range[0], node.range[1] - 1));
    for (let i = a; i <= b; i++) out.push(i);
  }
  return out;
}

// The parts of a dotted SQL name, unquoted: dax-sql's nameParts.
export const nameParts = ident => need().nameParts(String(ident));

// The bim's Direct Lake tables, by lower-cased table name: where each one lives in OneLake, as dax-sql's
// directLakeTables reads them from the TMSL. { lh: { workspace, item }, t: { schema, table } } for one its
// Direct Lake expression places by GUIDs, { item, t } for one named item.schema.table in the model's workspace.
export function directLakeTables(bim) {
  const out = new Map();
  for (const [name, l] of need().directLakeTables(bim)) {
    // One over a SQL endpoint is read once the host has said the item behind it (core/models/sqlendpoint.js).
    if (l.viaSqlEndpoint) continue;
    const t = { schema: l.schema, table: l.entity };
    out.set(name, l.inWorkspace ? { item: l.item, t } : { lh: { workspace: l.workspace, item: l.item }, t });
  }
  return out;
}

// The lakehouses a model reads, each once: by GUID, { workspace, item }, from a Direct Lake
// expression; by name, { workspaceName, itemName }, from tables named item.schema.table, in
// `workspace`, the model's.
export function lakehousesOf(bim, workspace = null) {
  const out = new Map();
  for (const l of directLakeTables(bim).values()) {
    if (l.lh) out.set(`${l.lh.workspace}/${l.lh.item}`, l.lh);
    else out.set(lc(JSON.stringify([l.item])), { workspaceName: workspace, itemName: l.item });
  }
  return [...out.values()];
}

// What kind of model it is (dax-sql's storageMode), as a phrase for saying why it cannot be opened: "an
// Import model", "a DirectQuery model", "a composite model", or Direct Lake over a SQL endpoint the host could
// not read from OneLake (core/models/sqlendpoint.js).
export function storageMode(bim) {
  const mode = need().storageMode(bim);
  if (mode === "directlake") {
    const lakes = lakehousesOf(bim).length;
    return lakes ? `Direct Lake on ${lakes} lakehouses` : "Direct Lake over a SQL endpoint";
  }
  return { composite: "a composite model", directquery: "a DirectQuery model", dual: "a Dual-mode model" }[mode] ?? "an Import model";
}

// Who turns a Direct Lake table into its SQL name: the host, which reads what an item's GUIDs are
// called from OneLake's own listings, or finds an item named in a workspace and its kind in the tree's
// listing. Set once by the panel and by the command line.
let tableNamer = null;
export const setTableNamer = fn => { tableNamer = fn; };

// Who reads a lakehouse table's columns from its metadata, no rows read: [{ name, type }] of
// { workspace, lakehouse (its name), schema, table }. Set once by the panel and by the command line.
let columnReader = null;
export const setColumnReader = fn => { columnReader = fn; };

// directLakeTables(), each with its SQL name as `ident`; `workspace` is the model's, where a
// table named item.schema.table is.
async function namedLakeTables(bim, workspace) {
  const lake = directLakeTables(bim);
  const list = [...lake.values()];
  if (!list.length) return lake;
  if (!tableNamer) throw new Error("Direct Lake tables cannot be named here");
  const names = await tableNamer(list.map(l => (l.lh ? { ...l.lh, ...l.t } : { workspaceName: workspace, itemName: l.item, ...l.t })));
  list.forEach((l, i) => { l.ident = names[i]; });
  return lake;
}

// A model file's format, from its path and text with nothing parsed (dax-sql's formatOf): 'tmsl', 'tmdl', 'ossie',
// or null for no model (a dbt schema.yml, one file of a Power BI project's TMDL folder). `modules`: the host's.
export async function formatOf(path, text, modules = null) {
  return (await ready(modules)).formatOf(path, text);
}

// The tables a model names schema.table and nothing more, as a Fabric semantic view's YAML does
// (`source: dbo.sales`): dax-sql's unplacedTables, in no lakehouse until one is said. [{ table (the model's), schema, entity }].
export function bareTables(bim) {
  const unplaced = need().unplacedTables(bim);
  return (bim?.model?.tables ?? []).filter(t => unplaced.has(lc(t.name))).map(t => ({ table: t.name, ...unplaced.get(lc(t.name)) }));
}

// A model file's TMSL, by dax-sql's reader of its format (readModel): `lakehouse`, where its schema.table tables are
// (dax-sql's catalog), for a file that doesn't say; `columnsOf`, the columns of an Ossie dataset that lists none, as
// dax-sql asks them. What a metric dax-sql left out is, is `skipped` on it, as defineView says it.
export function bimOf(path, text, m = need(), { lakehouse = null, columnsOf = null } = {}) {
  const { bim, skipped } = m.readModel(path, text, { parseYaml: m.parseYaml, ...(lakehouse ? { catalog: lakehouse } : {}),
    ...(columnsOf ? { columnsOf } : {}) });
  if (bim && typeof bim === "object") Object.defineProperty(bim, "skipped", { value: skipped, enumerable: false, configurable: true });
  return bim;
}

// The same, with the columns of each Ossie dataset that lists none read first, from its lakehouse table's metadata
// (setColumnReader): Fabric gives such a dataset every column its table has. dax-sql says which datasets
// (ossieSources) and asks for them as it reads. A table that can't be asked has its relationships' columns.
async function bimWithColumns(path, text, m, { lakehouse = null, workspace = null } = {}) {
  if (m.formatOf(path, text) !== "ossie" || !columnReader || !workspace) return bimOf(path, text, m, { lakehouse });
  let doc;
  try { doc = m.parseYaml(stripBom(text)); } catch (_) { return bimOf(path, text, m, { lakehouse }); }   // readModel says why
  // Where each dataset's table is, as dax-sql places it (ossieSources: { catalog, schema, entity }), and columnsOf
  // is asked with the same: one with no catalog is no lakehouse table to read.
  const read = new Map();
  const at = x => JSON.stringify([x.catalog, x.schema, x.entity]);
  await Promise.all(m.ossieSources(doc, lakehouse ? { catalog: lakehouse } : {}).map(async x => {
    if (!x.catalog) return;
    try { read.set(at(x), await columnReader({ workspace, lakehouse: x.catalog, schema: x.schema, table: x.entity })); }
    catch (e) { console.warn(`[semantic] the columns of ${x.catalog}.${x.schema}.${x.entity} could not be read: ${e.message}`); }
  }));
  return bimOf(path, text, m, { lakehouse, columnsOf: x => read.get(at(x)) ?? null });
}

// Where a table's SQL name says it lives: its first two parts (ws.lakehouse), as written.
function itemOfIdent(ident) {
  let dots = 0, q = false;
  for (let i = 0; i < ident.length; i++) {
    if (ident[i] === '"') q = !q;
    else if (ident[i] === "." && !q && ++dots === 2) return ident.slice(0, i);
  }
  return ident;
}

/**
 * A semantic view of a model file's text (a .bim, or an Ossie .yaml), of the model `name` in
 * `schema`, the model's workspace: SQL names it ws.model_semanticmodel. `mode`: 'create',
 * 'replace' or 'if_not_exists' (dax-sql's). Returns what the model view draws:
 * { name (its SQL name), view (the model's name), schema, file, sample, directLake, bim, exploreCompiler, lakeTables }:
 * `lakeTables`, each Direct Lake table's SQL name by its model table's name, lower-cased.
 */
export async function defineView(name, path, text, mode = "replace", modules = null, schema = null, lakehouse = null) {
  if (!schema) throw new Error(`a semantic model is named <workspace>.<model>${SUFFIX}: ${name} has no workspace`);
  const mods = await ready(modules);
  const { createCompiler, tmslToModel } = mods;
  const bim = await bimWithColumns(path, text, mods, { lakehouse, workspace: schema });
  const lake = await namedLakeTables(bim, schema);
  // A Direct Lake table is read by its SQL name, the engine making its view as a query
  // names it. Any other has no OneLake table behind it: a shorter name would resolve to
  // whatever happens to carry it in the engine, such as a Files/ view, so it is refused.
  const tableSource = t => {
    const l = lake.get(lc(t.name));
    if (l) return l.ident;
    // `t` is dax-sql's table: what the model file says of it is in the bim's.
    const bare = bareTables(bim).find(b => lc(b.table) === lc(t.name));
    throw new Error(`${t.name} is not a OneLake table, so it has no workspace.lakehouse.schema.table name to read` +
      (bare ? `: it is named ${bare.schema}.${bare.entity}, in no lakehouse — open the model file from disk and pick the lakehouse it reads` : ""));
  };
  // The items its tables are read from, by their SQL names — a model may read several.
  const where = [...new Set([...lake.values()].map(l => itemOfIdent(l.ident)))];
  // What the data says of the model (takeStats / probes), empty until it is read: a key not answered yet is
  // tested in the SQL, as with no stats. Defined again from the same file and tables (the command line
  // defines every kept view for each statement), the model keeps it: it holds while its tables' snapshots do.
  const sig = JSON.stringify([path, text, [...lake.values()].map(l => l.ident)]);
  const was = stats.get(lc([schema, viewName(name)].map(sqlPart).join(".")));
  const s = was && was.sig === sig ? was.s : makeState();
  // Live callbacks read from `s`: freshStats updates `s` and calls setFacts({ trailingSpaces: {} })
  // on both compilers to clear dax-sql's compiled SQL cache and rebuild padded-scan metadata in place.
  const known = {
    orphans: r => (Object.hasOwn(s.facts.orphans, r.key) ? s.facts.orphans[r.key] : undefined),
    trailingSpaces: c => s.facts.trailingSpaces[c.key] === true,
    tableRows: t => s.rows.get(lc(t.name)),
  };
  const at = { path, mode, db: MODEL_DB, schema, tableSource, tablesFrom: where.join(", ") || null, ...known };
  const model = tmslToModel(bim);
  const done = views.define(viewName(name), model, at);
  const v = views.get(modelKey(schema, name));
  // Explore's (explore/query.js): its rows go straight to the page, cast as EXPLORE_CASTS says.
  const exploreCompiler = createCompiler(model, { tableSource, castOutput: EXPLORE_CASTS, ...known });
  if (done === "created") {
    lakes.set(lc(v.sqlName), lake);
    const tableNames = new Map((bim?.model?.tables ?? []).map(t => [lc(t.name), t.name]));
    stats.set(lc(fullName(v)), {
      s, compiler: v.compiler, exploreCompiler, sig,
      tables: new Map([...lake].map(([table, l]) => [table, l.ident])),
      tableNames, factTables: pureFactTables(v.compiler.model), pending: null,
    });
  }
  return { name: fullName(v), view: modelOf(v.name), schema, file: basename(path), sample: sampleQuery(v),
           directLake: lake.size, bim, exploreCompiler, done, skipped: bim.skipped ?? [],
           lakeTables: Object.fromEntries([...lake].map(([table, l]) => [table, l.ident])) };
}

// Whether a model file's text opens as a model, with nothing defined: throws what opening it would
// say. A model file's Save asks it first, so a file is never written into one that doesn't open.
export async function checkModel(fileName, text, modules = null) {
  const mods = await ready(modules);
  mods.tmslToModel(bimOf(fileName, text, mods));
}

// A model opened from a file, in its workspace: under the semantic model's own name when it is
// one (the tree's click), else the file's — ws.nem_semanticmodel for nem.bim or nem.yaml.
// `lakehouse`: where its schema.table tables are, for a file that doesn't say (bimOf).
export const registerModel = (fileName, text, modules = null, schema = null, name = null, lakehouse = null) =>
  defineView(name || modelName(fileName), fileName, text, "replace", modules, schema, lakehouse);

// A Fabric semantic view: <lakehouse>/Context/Semantic Views/<view>/, its .yaml in Microsoft's format
// (https://learn.microsoft.com/en-us/fabric/fundamentals/semantic-views-yaml-reference). [, item, view] of a path in one.
export const FABRIC_VIEW_PATH = /^([^/]+)\/Context\/Semantic Views\/([^/]+)\//;
// The TMDL Fabric's Publish writes of a view (<lakehouse>/SystemContext/Semantic Views/<view>/<view>.tmdl): the
// model Fabric made, whole. [, item, view] of a path to one.
export const SYSTEM_VIEW_TMDL = /^([^/]+)\/SystemContext\/Semantic Views\/([^/]+)\/[^/]+\.tmdl$/i;

/**
 * A Fabric semantic view as TMSL, the model Fabric's Publish makes of it, read by dax-sql (readModel, as: 'fabric'):
 * its files (`files`, [{ path, text }]) merged as Fabric merges them, each dataset a Direct Lake table of the view's
 * lakehouse (`lakehouse`, its name) with the columns its table has (`columnsOf(schema, table)`, [{ name, type }]: read
 * here first, for the datasets dax-sql lists), and the DAX metrics in Fabric's Metrics table. What Publish refuses but
 * a model can do without is left out by dax-sql, and is `skipped` on the TMSL.
 */
export async function fabricViewBim(view, files, { lakehouse, columnsOf }, modules = null) {
  const m = await ready(modules);
  if (!files.length) throw new Error(`${view} has no .yaml file in its folder`);
  const folder = Object.fromEntries(files.map(f => [String(f.path), String(f.text)]));
  const read = { parseYaml: m.parseYaml, as: "fabric", catalog: lakehouse };
  // The columns of every dataset the view keeps, read before dax-sql asks: its readers are not asynchronous.
  const cols = new Map();
  let sources = null;
  try { sources = m.ossieSources(Object.fromEntries(files.map(f => [String(f.path), m.parseYaml(stripBom(f.text))])), { as: "fabric", catalog: lakehouse }); }
  catch (_) { /* not YAML, or not a view: readModel says which, by file */ }
  const at = x => JSON.stringify([x.schema, x.entity]);
  if (sources) {
    await Promise.all(sources.map(async x => { cols.set(at(x), await columnsOf(x.schema, x.entity).catch(() => [])); }));
  }
  const { bim, skipped } = m.readModel(`Semantic Views/${view}`, folder, { ...read, columnsOf: x => cols.get(at(x)) ?? [] });
  Object.defineProperty(bim, "skipped", { value: skipped, enumerable: false, configurable: true });
  return bim;
}

// A column's type in TMSL's words, from the Iceberg schema (long, decimal(18,2), timestamp) or DuckDB's DESCRIBE
// (BIGINT, DECIMAL(18,2), TIMESTAMP WITH TIME ZONE): dax-sql's tmslType. null: a type a model can't hold, left out.
const tmslType = type => (typeof type === "string" ? need().tmslType(type) : null);   // not a string: Iceberg's struct, list or map

// A table's dates and times as text: the date alone at midnight, else the time too. A model's
// date column shows as a date (EXPLORE_CASTS), but a table's event timestamps are kept apart,
// not shown as the same date row after row.
const asTs = s => `CAST(${s} AS TIMESTAMP)`;

// A date or timestamp column's grains in a table's Pivot: [suffix, TMSL type, expression].
const DATE_GRAINS = [
  ["year", "int64", c => `year(${c})`],
  ["month", "dateTime", c => `CAST(date_trunc('month', ${c}) AS DATE)`],
  ["day", "dateTime", c => `CAST(${c} AS DATE)`],   // a timestamp's only
];
const TABLE_CASTS = {
  ...EXPLORE_CASTS,
  datetime: s => `CASE WHEN CAST(${asTs(s)} AS TIME) = TIME '00:00:00' THEN CAST(CAST(${asTs(s)} AS DATE) AS VARCHAR) ` +
                 `ELSE CAST(${asTs(s)} AS VARCHAR) END`,
};

/**
 * A lakehouse table as a model of its own, for the Pivot: one table, no relationships, and one
 * measure, its row count, so the pivot answers before a column is dragged. Made from the
 * columns the table's metadata lists, so nothing is read to build it; its queries read the
 * table by its SQL name, which the engine opens as a query names it. Not a view: SQL cannot
 * name it. Returns { name (what its SQL says FROM), tmsl, compiler, plainSql }.
 */
export async function tableModel(table, sqlName, columns, modules = null) {
  const { createCompiler, tmslToModel } = await ready(modules);
  const listed = (columns || []).filter(c => tmslType(c.type));
  const names = new Set(listed.map(c => lc(c.name)));
  // A date's grains as columns of their own, next to it: <column>_year, _month, and _day for a
  // timestamp. The pivot groups by them as by any column; the model reads them from the table
  // with them added (tableSource), and the SQL a person gets writes each as its expression.
  const grains = new Map();   // grain column -> (column as SQL writes it) => its expression
  const cols = [];
  for (const c of listed) {
    const dataType = tmslType(c.type);
    cols.push({ name: c.name, dataType, sourceColumn: c.name });
    if (dataType !== "dateTime") continue;
    const ts = /^timestamp/i.test(String(c.type).trim());
    for (const [g, type, fn] of DATE_GRAINS) {
      const name = `${c.name}_${g}`;
      if ((g === "day" && !ts) || names.has(lc(name))) continue;
      names.add(lc(name));
      grains.set(name, q => fn(q(c.name)));
      // Marked as worked out (explore.js draws it apart): the table has no such column.
      cols.push({ name, dataType: type, sourceColumn: name, derivedFrom: c.name, derivedAs: g,
        description: `${c.name} by ${g}, worked out as ${fn(c.name)}: not a column of the table` });
    }
  }
  const rows = ["Rows", "Row count", "Rows (count)"].find(n => !names.has(lc(n)));
  const bim = { model: { tables: [{
    name: table, columns: cols,
    measures: [{ name: rows, expression: `COUNTROWS('${table.replace(/'/g, "''")}')`, formatString: "#,0" }],
    partitions: [{ source: { type: "entity", entityName: table } }],
  }], relationships: [] } };
  const from = grains.size
    ? `(SELECT *, ${[...grains].map(([n, fn]) => `${fn(quoteIdent)} AS ${quoteIdent(n)}`).join(", ")} FROM ${sqlName})`
    : sqlName;
  const compiler = createCompiler(tmslToModel(bim), { tableSource: () => from, castOutput: TABLE_CASTS });
  // The shelves' query as SQL over the table itself, as a person writes it (explore.js
  // modelSql): with one table and no relationships the two mean the same, the measure being
  // COUNT(*) and a grain its expression.
  const plainSql = {
    from: sqlName,
    measure: n => (n === rows ? "COUNT(*)" : null),
    column: (n, q) => grains.get(n)?.(q) ?? null,
  };
  // The grains it worked out, which the views mark apart: { [table]: { [column]: { from, as } } }.
  const derived = { [table]: Object.fromEntries(cols.filter(c => c.derivedFrom).map(c => [c.name, { from: c.derivedFrom, as: c.derivedAs }])) };
  return { name: modelName(table), tmsl: bim.model, compiler, plainSql, derived };
}

// A part of a model's SQL name: bare, or quoted in double quotes or backticks (modelNameParts).
const PART_RE = '(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|[A-Za-z_\\u00C0-\\uFFFF][A-Za-z0-9_$\\u00C0-\\uFFFF]*)';
const DOT_RE = "\\s*\\.\\s*";
const unq = x => (x[0] === '"' ? x.slice(1, -1).replace(/""/g, '"') : x[0] === '`' ? x.slice(1, -1).replace(/``/g, '`') : x);
const partsOf = name => [...name.matchAll(new RegExp(PART_RE, "g"))].map(m => unq(m[0]));
// A dotted name's model, { workspace, model, qualified }, or null when it names none.
function modelRef(parts) {
  const p = parts.length === 3 && lc(parts[0]) === MODEL_DB ? parts.slice(1) : parts;
  const model = p.length === 2 && modelOf(p[1]);
  return model ? { workspace: p[0], model, qualified: p !== parts } : null;
}
// The models a statement reads (ws.model_semanticmodel, or onelake.ws.model_semanticmodel), as dax-sql's
// tokenizer finds them (views.names: comments, strings and quoted names as SQL has them), each
// { parts, view, ref }: `ref`, the model's { workspace, model }.
function modelsNamed(sql) {
  return views.names(String(sql), { match: parts => !!modelRef(parts) })
    .map(n => ({ ...n, ref: modelRef(n.parts) }));
}

// The semantic models a statement names that are not views here yet, as [{ workspace, model }] as written:
// the host opens each before the statement runs.
export async function unopenedModels(sql, modules = null) {
  const s = String(sql);
  if (!lc(s).includes(SUFFIX)) return [];
  await ready(modules);
  const out = [];
  for (const { ref } of modelsNamed(s)) {
    if (hasView(modelKey(ref.workspace, ref.model))) continue;
    if (!out.some(r => lc(r.workspace) === lc(ref.workspace) && lc(r.model) === lc(ref.model))) {
      out.push({ workspace: ref.workspace, model: ref.model });
    }
  }
  return out;
}

// What the data says of the models a statement names: which relationships' many side holds a key
// its one side lacks (dax-sql's orphans), which text columns end in spaces (trailingSpaces), and
// each table's approximate row count (dax-sql's tableRows hint). With them a relationship whose keys
// all match has no blank-row test, a padded column reads trimmed, and near-fact-grain CTEs/pre-aggs
// are avoided. Facts are checked lazily for the tables touched by a query (or all model tables when
// `touched` is omitted) and cached per table snapshot; moving a table's snapshot evicts only facts
// touching that table plus cached key probes. `snapshots(names)` returns either `{ snap, rows } | null`
// (lake.tableMeta) or legacy `snap | null` (lake.snapshots).
export async function takeStats(sql, run, snapshots) {
  const s = String(sql);
  if (!views || !lc(s).includes(SUFFIX)) return;
  const done = new Set();
  for (const { ref } of modelsNamed(s)) {
    const v = views.get(modelKey(ref.workspace, ref.model));
    if (!v || done.has(fullName(v))) continue;
    done.add(fullName(v));
    await takeStatsOf(fullName(v), run, snapshots);
  }
}

// The same, of one view by its name (defineView's `name`). One look at a time for a model: a second
// query waits for the first's. `touched` (optional Set<lcTableName>): check only those tables.
export function takeStatsOf(name, run, snapshots, touched = null) {
  const rec = stats.get(lc(name));
  if (!rec) return Promise.resolve({ changed: false, now: new Map() });
  const next = (rec.pending || Promise.resolve())
    .then(() => freshStats(rec, run, snapshots, touched))
    .catch(e => { console.warn(`[stats] ${name}: ${e.message}`); return { changed: false, now: new Map() }; });
  rec.pending = next.then(() => {});
  return next;
}

// Evict cached facts and probe results touching any table in `moved`.
function evictTables(s, moved) {
  if (!moved.size) return false;
  let removed = false;
  for (const t of moved) {
    s.checkedTables.delete(t);
    for (const pk of [...s.checkedPairs]) {
      const [a, b] = pk.split("\u0000");
      if (a === t || b === t) s.checkedPairs.delete(pk);
    }
  }
  for (const kind of ["orphans", "trailingSpaces"]) {
    for (const [k, deps] of Object.entries(s.factDeps[kind])) {
      if (deps.some(d => moved.has(d))) {
        delete s.facts[kind][k];
        delete s.factDeps[kind][k];
        removed = true;
      }
    }
  }
  if (s.probes.size) { s.probes.clear(); removed = true; }
  return removed;
}

async function readModelMeta(rec, snapshots) {
  const names = [...rec.tables.keys()];
  if (!names.length || !snapshots) return new Map();
  const list = await snapshots(names.map(t => rec.tables.get(t)));
  return new Map(names.map((t, i) => [t, parseMeta(list?.[i])]));
}

async function freshStats(rec, run, snapshots, touched = null) {
  const { s, compiler, tables, tableNames } = rec;
  const names = [...tables.keys()];
  const now = await readModelMeta(rec, snapshots);

  // Sync per-table snapshots and tableRows hints, evicting facts for any table whose snapshot moved.
  let changed = false;
  const moved = new Set();
  for (const t of names) {
    const cur = now.get(t) || { snap: null, rows: null };
    if (s.at.has(t) && s.at.get(t) !== cur.snap) moved.add(t);
    s.at.set(t, cur.snap);
    if (cur.rows != null) {
      if (s.rows.get(t) !== cur.rows) { s.rows.set(t, cur.rows); changed = true; }
    } else if (s.rows.has(t)) {
      s.rows.delete(t);
      changed = true;
    }
  }
  if (evictTables(s, moved)) changed = true;
  if (changed) syncCompilers(rec);

  // Determine which pinned tables still need facts checked for this query.
  const wanted = touched ? names.filter(t => touched.has(t)) : names;
  const pinnedWanted = wanted.filter(t => now.get(t)?.snap != null);
  if (!pinnedWanted.length) return { changed, now };

  let needsCheck = false;
  for (const t of pinnedWanted) if (!s.checkedTables.has(t)) { needsCheck = true; break; }
  if (!needsCheck) {
    for (let i = 0; i < pinnedWanted.length && !needsCheck; i++) {
      for (let j = i + 1; j < pinnedWanted.length; j++) {
        if (!s.checkedPairs.has(pairKey(pinnedWanted[i], pinnedWanted[j]))) { needsCheck = true; break; }
      }
    }
  }
  if (!needsCheck || !run) return { changed, now };

  // Ask dax-sql which facts apply to the pinned touched tables, then query only the unchecked ones.
  const modelTables = pinnedWanted.map(t => tableNames.get(t) || t);
  const scope = compiler.factsCheck({ tables: modelTables });
  const unchecked = [
    ...Object.keys(scope.tables.orphans).filter(k => !Object.hasOwn(s.facts.orphans, k)),
    ...Object.keys(scope.tables.trailingSpaces).filter(k => !Object.hasOwn(s.facts.trailingSpaces, k)),
  ];
  let ran = false;
  if (unchecked.length) {
    const check = unchecked.length === Object.keys(scope.tables.orphans).length + Object.keys(scope.tables.trailingSpaces).length
      ? scope
      : compiler.factsCheck({ tables: modelTables, only: unchecked });
    if (check.sql) {
      const got = check.read((await run(check.sql)).rows[0] || {});
      const after = await readModelMeta(rec, snapshots);
      const stillPinned = table => {
        const a = after.get(lc(table))?.snap, b = now.get(lc(table))?.snap;
        return a != null && (b == null || a === b);
      };
      for (const [k, v] of Object.entries(got.orphans)) {
        const deps = check.tables.orphans[k].map(lc);
        if (deps.every(stillPinned)) {
          s.facts.orphans[k] = v;
          s.factDeps.orphans[k] = deps;
          ran = true;
        }
      }
      for (const [k, v] of Object.entries(got.trailingSpaces)) {
        const deps = check.tables.trailingSpaces[k].map(lc);
        if (deps.every(stillPinned)) {
          s.facts.trailingSpaces[k] = v;
          s.factDeps.trailingSpaces[k] = deps;
          ran = true;
        }
      }
      for (const t of names) {
        const cur = after.get(t) || { snap: null, rows: null };
        s.at.set(t, cur.snap);
        if (cur.rows != null) s.rows.set(t, cur.rows);
      }
      for (const t of pinnedWanted) if (stillPinned(t)) s.checkedTables.add(t);
      for (let i = 0; i < pinnedWanted.length; i++) {
        if (!stillPinned(pinnedWanted[i])) continue;
        for (let j = i + 1; j < pinnedWanted.length; j++) {
          if (stillPinned(pinnedWanted[j])) s.checkedPairs.add(pairKey(pinnedWanted[i], pinnedWanted[j]));
        }
      }
      if (ran) { syncCompilers(rec); changed = true; }
      return { changed, now: after };
    }
  }
  for (const t of pinnedWanted) s.checkedTables.add(t);
  for (let i = 0; i < pinnedWanted.length; i++) {
    for (let j = i + 1; j < pinnedWanted.length; j++) s.checkedPairs.add(pairKey(pinnedWanted[i], pinnedWanted[j]));
  }
  return { changed, now };
}

// Run one 2-stage dimension key probe via `run`:
//   - [] or [v1, ...] for <= maxKeys distinct values
//   - { min, max, hasNull, count } for > maxKeys numeric/date values (up to PROBE_MAX_RANGE_ROWS)
//   - { skip: true } on overflow, non-range > maxKeys, unsafe value, or any query error.
async function executeProbe(probe, run, maxKeys = PROBE_MAX_KEYS) {
  const isDate = probe.type === "date" || probe.type === "datetime";
  const kExpr = isDate ? "CAST(k AS VARCHAR)" : "k";
  try {
    const res = await run(`SELECT ${kExpr} AS k FROM (${probe.sql}) _p LIMIT ${maxKeys + 1}`);
    const rows = res?.rows || [];
    const col = res?.fields?.[0]?.name ?? res?.fields?.[0] ?? "k";
    if (rows.length <= maxKeys) {
      const out = [];
      for (const r of rows) {
        const raw = Array.isArray(r) ? r[0] : (Object.hasOwn(r, col) ? r[col] : Object.values(r)[0]);
        if (raw === null || raw === undefined) { out.push(null); continue; }
        const v = normalizeProbeValue(raw, probe.type);
        if (v === null) return { skip: true };
        out.push(v);
      }
      return out;
    }
    if (!RANGE_PROBE_TYPES.has(probe.type)) return { skip: true };
    const loExpr = isDate ? "CAST(min(k) AS VARCHAR)" : "min(k)";
    const hiExpr = isDate ? "CAST(max(k) AS VARCHAR)" : "max(k)";
    const agg = await run(`SELECT count(*)::BIGINT AS n, bool_or(k IS NULL) AS has_null, ${loExpr} AS lo, ${hiExpr} AS hi FROM (${probe.sql}) _p`);
    const row = agg?.rows?.[0];
    if (!row) return { skip: true };
    const n = Number(Array.isArray(row) ? row[0] : row.n);
    if (!Number.isFinite(n) || n > PROBE_MAX_RANGE_ROWS) return { skip: true };
    const hasNull = Boolean(Array.isArray(row) ? row[1] : row.has_null);
    const rawLo = Array.isArray(row) ? row[2] : row.lo;
    const rawHi = Array.isArray(row) ? row[3] : row.hi;
    const min = rawLo == null ? null : normalizeProbeValue(rawLo, probe.type);
    const max = rawHi == null ? null : normalizeProbeValue(rawHi, probe.type);
    if ((rawLo != null && min === null) || (rawHi != null && max === null)) return { skip: true };
    return { min, max, hasNull, count: n };
  } catch (_) {
    return { skip: true };
  }
}

// Evaluate uncached 2-stage key probes for one or more models (`recs`: [{ rec, now }]).
// Skips probes touching pure fact tables, tables > PROBE_MAX_TABLE_ROWS, or unpinned tables.
// Returns true if at least one probe produced an active pruning answer (not `{ skip: true }`).
async function runProbes(probes, recs, run, snapshots, maxKeys = PROBE_MAX_KEYS) {
  if (!probes?.length || !run) return false;
  const toRun = [];
  for (const p of probes) {
    // Find which model(s) own the tables referenced by this probe.
    const hits = [];
    let safe = true, cached = false;
    for (const item of recs) {
      const touched = tablesInSql(p.sql, item.rec.tables);
      if (!touched.size) continue;
      if (item.rec.s.probes.has(p.key)) { cached = true; break; }
      hits.push({ item, touched });
      for (const t of touched) {
        const meta = item.now.get(t);
        if (item.rec.factTables.has(t) || meta?.snap == null || (meta.rows != null && meta.rows > PROBE_MAX_TABLE_ROWS)) {
          safe = false;
          break;
        }
      }
      if (!safe) break;
    }
    if (cached || !hits.length) continue;
    const owner = hits[0].item;
    if (!safe) {
      if (owner.rec.s.probes.size >= PROBE_CACHE_LIMIT) owner.rec.s.probes.clear();
      owner.rec.s.probes.set(p.key, { skip: true });
      continue;
    }
    toRun.push({ probe: p, owner, hits });
  }
  if (!toRun.length) return false;

  const answers = await Promise.all(toRun.map(x => executeProbe(x.probe, run, maxKeys)));
  // Verify snapshots of all touched tables did not move while probes ran.
  const owners = [...new Set(toRun.flatMap(x => x.hits.map(h => h.item)))];
  const afterByOwner = new Map(await Promise.all(owners.map(async o => [o, await readModelMeta(o.rec, snapshots)])));
  let active = false;
  toRun.forEach((x, i) => {
    const stillPinned = x.hits.every(({ item, touched }) => {
      const after = afterByOwner.get(item);
      return [...touched].every(t => {
        const a = after.get(t)?.snap, b = item.now.get(t)?.snap;
        return a != null && a === b;
      });
    });
    if (!stillPinned) return;
    const ans = answers[i];
    if (x.owner.rec.s.probes.size >= PROBE_CACHE_LIMIT) x.owner.rec.s.probes.clear();
    x.owner.rec.s.probes.set(x.probe.key, ans);
    if (!ans?.skip) active = true;
  });
  return active;
}

// A model's SQL name read back: { workspace, model }, or null when it is not one.
export function modelNameParts(sqlName) {
  const s = String(sqlName).trim();
  const whole = new RegExp(`^${PART_RE}(?:${DOT_RE}${PART_RE})*$`);
  const ref = whole.test(s) && modelRef(partsOf(s));
  return ref ? { workspace: ref.workspace, model: ref.model } : null;
}

export function dropView(name) {
  const v = views && views.get(name);
  if (!v) return;
  views.drop([v.db, v.schema, v.name], { ifExists: true });
  lakes.delete(lc(v.sqlName));
  stats.delete(lc(fullName(v)));
}

export const hasView = name => !!(views && views.get(name));

// Whether a statement can be about a semantic model: one is named ws.model_semanticmodel, and
// described by SHOW SEMANTIC …. Any other statement has no use for the views, loaded or not. A
// false yes costs only a wait.
export function aboutModels(sql) {
  return lc(String(sql)).includes("semantic");
}

// SHOW SEMANTIC VIEWS: every model the catalog has (the engine lists each one the cache knows,
// engine-host.js listCatalog), in dax-sql's columns. A model opened here has its file and the
// items its tables are read from; one not opened yet has neither.
const SHOW_VIEWS = /^\s*show\s+semantic\s+views\s*;?\s*$/i;
function showViewsSql() {
  const opened = views ? views.list() : [];
  const rows = opened.map(v => `(${[v.schema, v.name, v.path, v.tablesFrom].map(x => (x == null ? "NULL" : sqlStr(x))).join(", ")})`);
  const o = rows.length
    ? `(VALUES ${rows.join(", ")}) o(schema_name, view_name, path, tables_from)`
    : "(SELECT NULL::VARCHAR AS schema_name, NULL::VARCHAR AS view_name, NULL::VARCHAR AS path, NULL::VARCHAR AS tables_from WHERE false) o";
  // A model is a view named <model>_semanticmodel in a workspace's schema, which is a schema of the engine's
  // catalog directly: a table of that name is in an item's schema, under its workspace.
  return `SELECT v.database_name, v.schema_name, v.view_name, o.path, o.tables_from
FROM duckdb_views() v JOIN duckdb_schemas() s ON s.database_oid = v.database_oid AND s.oid = v.schema_oid
LEFT JOIN ${o}
  ON lower(o.schema_name) = lower(v.schema_name) AND lower(o.view_name) = lower(v.view_name)
WHERE v.database_name = '${MODEL_DB}' AND s.parent_schema_oid IS NULL AND lower(v.schema_name) <> 'main'
  AND lower(v.view_name) LIKE '%\\${SUFFIX}' ESCAPE '\\' AND length(v.view_name) > ${SUFFIX.length}
ORDER BY v.schema_name, v.view_name`;
}

// dax-sql's CREATE and DROP SEMANTIC VIEW, which this extension does not take: a model is
// there because Fabric has it (or a lakehouse's Files/ holds it), never because SQL made it.
const NO_DDL ="Not run: a semantic model is not made or dropped " +
  `in SQL — open one in the tree, or name it <workspace>.<model>${SUFFIX} in a query.`;

// REFRESH SEMANTIC VIEW v: what the data says of it (its facts, row counts and cached key probes) is read
// again, by its next query. Its definition is Fabric's, read again by Refresh on its workspace in the tree.
// Returns its name as SQL writes it.
function refreshView(name) {
  const v = views.get(name);
  if (!v) throw new Error(`There is no semantic view ${name} open here`);
  const rec = stats.get(lc(fullName(v)));
  if (rec) {
    rec.s.at.clear();
    rec.s.rows.clear();
    rec.s.checkedTables.clear();
    rec.s.checkedPairs.clear();
    rec.s.probes.clear();
    for (const k of Object.keys(rec.s.facts.orphans)) delete rec.s.facts.orphans[k];
    for (const k of Object.keys(rec.s.facts.trailingSpaces)) delete rec.s.facts.trailingSpaces[k];
    rec.s.factDeps.orphans = {};
    rec.s.factDeps.trailingSpaces = {};
    syncCompilers(rec);
  }
  return fullName(v);
}

// Merged probe cache across the semantic models referenced by a statement.
function mergedProbes(recs) {
  const map = new Map();
  for (const rec of recs) for (const [k, v] of rec.s.probes) map.set(k, v);
  return map;
}

// Views referenced by `sql`, deduplicated, as their `stats` records.
function referencedRecs(sql) {
  if (!views || !lc(String(sql)).includes(SUFFIX)) return [];
  const seen = new Set(), out = [];
  for (const { ref } of modelsNamed(sql)) {
    const v = views.get(modelKey(ref.workspace, ref.model));
    if (!v) continue;
    const key = lc(fullName(v));
    if (seen.has(key)) continue;
    seen.add(key);
    const rec = stats.get(key);
    if (rec) out.push({ name: fullName(v), rec });
  }
  return out;
}

/**
 * What a statement asks, in dax-sql's words (createViews().rewrite): null when it names no
 * view, else { sql } to run, and `compiled`, dax-sql's SQL alone (sql is it, with the
 * statement as written in a comment in front). One statement.
 *
 * When `run` and `snapshots` are supplied, performs lazy per-query factsCheck (for touched tables
 * only, feeding tableRows hints and calling setFacts()) and 2-stage dimension key probing
 * (skipping pure fact tables and tables > 250k rows, cached per DuckLake snapshot).
 */
export async function statement(sql, modules = null, { run = null, snapshots = null, maxKeys = PROBE_MAX_KEYS } = {}) {
  const text = String(sql);
  if (SHOW_VIEWS.test(text)) return { sql: showViewsSql() };
  if (!views) {
    // Nothing defined yet: only a statement about views needs the compiler loaded.
    if (!/\bsemantic\b/i.test(text)) return null;
    await ready(modules);
  }
  const refs = run && snapshots ? referencedRecs(text) : [];
  const rewrite = () => views.rewrite(text, refs.length ? { probes: mergedProbes(refs.map(r => r.rec)), maxKeys } : {});
  let out = rewrite();
  if (!out) return null;
  if (out.length !== 1) throw new Error("Run one statement at a time (no ';').");
  let [entry] = out;
  // dax-sql says what a statement is by its entry: { create }, { drop } (refused: see NO_DDL), { refresh }, or { sql }.
  if (entry.create || entry.drop) throw new Error(NO_DDL);
  if (entry.refresh) {
    const name = refreshView(entry.refresh.name);
    const said = `SELECT ${sqlStr(name)} AS semantic_view, 'its facts are read again by its next query' AS refreshed`;
    return { sql: said, compiled: said };
  }
  if (entry.sql == null) throw new Error(`Not run: dax-sql gave nothing to run for this statement (${Object.keys(entry).join(", ")})`);

  if (refs.length) {
    // Only check facts for model tables actually referenced in the compiled SQL (DESCRIBE / SHOW SEMANTIC touch none).
    // When cached probes already exist (e.g. an earlier empty probe rewrote the query to FALSE, leaving 0 tables),
    // still refresh snapshots first so a moved table evicts stale probes before deciding what is touched.
    const active = [];
    let factsChanged = false;
    for (const { name, rec } of refs) {
      const touched = tablesInSql(entry.sql, rec.tables);
      if (!touched.size && !rec.s.probes.size) continue;
      const r = await takeStatsOf(name, touched.size ? run : null, snapshots, touched);
      if (r.changed) factsChanged = true;
      if (touched.size) active.push({ rec, now: r.now });
    }
    if (factsChanged) {
      out = rewrite();
      if (out?.length === 1 && out[0].sql != null) [entry] = out;
      // Recompute touched tables / active models if clearing stale probes restored dropped table scans.
      active.length = 0;
      let moreChanged = false;
      for (const { name, rec } of refs) {
        const touched = tablesInSql(entry.sql, rec.tables);
        if (!touched.size) continue;
        const r = await takeStatsOf(name, run, snapshots, touched);
        active.push({ rec, now: r.now });
        if (r.changed) moreChanged = true;
      }
      if (moreChanged) {
        out = rewrite();
        if (out?.length === 1 && out[0].sql != null) [entry] = out;
      }
    }
    if (active.length && entry.probes?.length) {
      const gotProbes = await runProbes(entry.probes, active, run, snapshots, maxKeys);
      if (gotProbes) {
        out = rewrite();
        if (out?.length === 1 && out[0].sql != null) [entry] = out;
      }
    }
  }
  return { sql: withSource(text, entry.sql), compiled: entry.sql };
}

/**
 * Compile an Explore/Pivot model query for registered semantic model `name` with lazy per-query
 * factsCheck, tableRows hints, and 2-stage dimension key probes. Falls back cleanly when `name`
 * is not a registered semantic view (e.g. a single-table Pivot via tableModel).
 */
export async function compileExplore(name, sql, { run = null, snapshots = null, maxKeys = PROBE_MAX_KEYS } = {}) {
  const rec = stats.get(lc(name));
  if (!rec || !rec.exploreCompiler) return null;
  const text = String(sql);
  if (rec.exploreCompiler.isDax?.(text)) throw new Error("Explore takes SQL: SELECT … FROM the model, or SQL over the tables");
  const compile = () => rec.exploreCompiler.compileStatement(text, name, run && snapshots ? { probes: rec.s.probes, maxKeys } : {});
  let res = compile();
  if (run && snapshots && res.sql !== text) {
    let touched = tablesInSql(res.sql, rec.tables);
    if (touched.size || rec.s.probes.size) {
      let r = await takeStatsOf(name, touched.size ? run : null, snapshots, touched);
      if (r.changed) {
        res = compile();
        touched = tablesInSql(res.sql, rec.tables);
        if (touched.size) {
          r = await takeStatsOf(name, run, snapshots, touched);
          if (r.changed) res = compile();
        }
      }
      if (touched.size) {
        const probes = res.probes ?? (res.relations || []).flatMap(rel => rel.probes ?? []);
        if (probes.length) {
          const gotProbes = await runProbes(probes, [{ rec, now: r.now }], run, snapshots, maxKeys);
          if (gotProbes) res = compile();
        }
      }
    }
  }
  return res.sql === text ? res.sql : withSource(text, res.sql);
}

// A view's Direct Lake tables: the model's table name, the engine's view of it — which SQL
// can name directly to read the raw table — and where it lives in OneLake: `lh` (by GUID) for one its
// Direct Lake expression places, `item` (by name, in the model's workspace) for one named item.schema.table.
export function lakeTablesOf(name) {
  const v = views && views.get(name);
  const lake = v && lakes.get(lc(v.sqlName));
  if (!lake) return [];
  return [...lake].map(([table, l]) => ({ table, ident: l.ident, schema: l.t.schema, entity: l.t.table, lh: l.lh, item: l.item }));
}

// A model's first measure, and the first text column of another table it can be sliced by, as dax-sql's contract
// lists them (describe, dimensionsOf): { measure, column: { table, name } | null }, or null with no measure.
// The editor's sample query.
export function starterChart(compiler) {
  const [measure] = compiler.describe().measures;
  if (!measure) return null;
  let column = null;
  try {
    for (const t of compiler.dimensionsOf(measure.name)) {
      if (t.hidden || lc(t.name) === lc(measure.table)) continue;
      const c = t.columns.find(c => c.type === "string");
      if (c) { column = { table: t.name, name: c.name }; break; }
    }
  } catch (_) { /* no slicer, then — the measure alone is still a query */ }
  return { measure: measure.name, column };
}

// What the editor offers once a model is open: one measure by one column it can slice by,
// or the model's field list when it has no measure.
function sampleQuery(v) {
  const name = sqlPart;
  const full = fullName(v);
  const head = `-- ${full} is a semantic model: AGG(measure) is a measure, ` +
               `SHOW SEMANTIC METRICS IN ${full} lists them all.\n`;
  const chart = starterChart(v.compiler);
  if (!chart) return `${head}SHOW SEMANTIC DIMENSIONS IN ${full}`;
  const agg = `AGG(${name(chart.measure)}) AS ${quoteIdent(chart.measure)}`;
  return chart.column
    ? `${head}SELECT ${name(chart.column.table)}.${name(chart.column.name)}, ${agg}\nFROM ${full}\nGROUP BY ALL\nORDER BY 1`
    : `${head}SELECT ${agg}\nFROM ${full}`;
}
