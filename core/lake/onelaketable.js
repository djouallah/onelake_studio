'use strict';
// =============================================================================
// onelaketable.js — a OneLake table, Delta or Iceberg, kept in DuckLake from its own metadata
// =============================================================================
// A reader per format turns a table's metadata into one shape: its schema, and its live files with their sizes,
// row counts, partition values and deletes. syncTable then brings a DuckLake table to that state in one snapshot:
// a file no longer live gets an end snapshot, a new one a row. No data file is read. DuckDB reads the log
// (read_text, a checkpoint with read_parquet) or the manifests (iceberg_metadata) through whatever file system the
// path names, so a local folder and abfss:// go the same way.
//
// What DuckLake needs that isn't obvious (docs/CATALOG.md, "A file store on DuckLake"):
// - The lake's own data_path is remote, and each table's path is its folder, absolute: on Windows a local data_path
//   turns every remote path into a local one.
// - A Delta partition column isn't in its files. DuckLake reads it from the col=value folder name when the name
//   mapping marks it, so a local copy keeps the file's relative path.
// - A deletion vector is the same bytes as an Iceberg Puffin delete file, sliced out of the .bin it is packed in.
// - Every file's size is needed: with none, a read stops on an internal error that takes the database with it.
// - CREATE and ALTER reach the metadata only at commit, so a schema change is committed before the files.
//
// No `vscode` import, and no network of its own: what it reads goes through the DuckDB connection it is given.
// =============================================================================

const { createHash } = require('node:crypto');
const { mkdirSync, writeFileSync, statSync, existsSync } = require('node:fs');
const { sqlStr: q, quoteIdent: qi, assertOneLakeUrl } = require('../sql');
const { DFS_ORIGIN } = require('../names');
const { crc32 } = require('../crc32');

// The lake's metadata, by a name a statement can read it by: system_internal.ducklake_snapshot and the rest.
const META = 'system_internal';
// What each lake table was last synced from, so a restart forgets nothing: its folder, the catalog's metadata
// location, the table's own version, and for Delta its log's live files then, which the next sync goes on from.
const SYNCED = `${META}.studio_synced`;
// What this file makes of a table's metadata, by number: one made by an older reader could be wrong in a way since
// put right, so its table is made again from its metadata, and nothing of its log is gone on from.
const READER = 2;
// Each table's lake table by its name in `lake`, the reader that made it, and the columns it was made with. A table
// whose columns changed in a way a lake table can't follow is made again beside the old one, under another name, and
// this row moves to it in the transaction that fills it: no statement finds it half made.
const SHAPES = `${META}.studio_shape`;
// Tables not to be read, and why, at the metadata location that was found so. No why: being synced, not checked yet.
const REFUSED = `${META}.studio_refused`;
// Lake tables replaced by another, and since when: dropped once no statement can still be on its way to one.
const GONE = `${META}.studio_gone`;
// Commits read at once: over OneLake each is a request of a second or two.
const COMMITS_AT_ONCE = 16;
const rows = async (c, sql) => (await c.runAndReadAll(sql)).getRowObjectsJson();
const one = async (c, sql) => Object.values((await rows(c, sql))[0] || {});
// A table this reader would get wrong: said, and kept as said (refuseTable), rather than read wrong.
const cannot = why => Object.assign(new Error(why), { unreadable: true });
const isUrl = p => /^[a-z][a-z0-9+.-]*:\/\//i.test(p);

// ---------------------------------------------------------------------------- Delta

const PRIM = { long: 'BIGINT', integer: 'INTEGER', short: 'SMALLINT', byte: 'TINYINT', float: 'FLOAT', double: 'DOUBLE',
  string: 'VARCHAR', binary: 'BLOB', boolean: 'BOOLEAN', date: 'DATE', timestamp: 'TIMESTAMPTZ', timestamp_ntz: 'TIMESTAMP' };

// A field as a tree: its name, its name in the files, its DuckDB type, and its children's.
function deltaField(f) {
  const physical = (f.metadata && f.metadata['delta.columnMapping.physicalName']) || f.name;
  return { name: f.name, physical, ...deltaType(f.type) };
}
function deltaType(t) {
  if (typeof t === 'string') {
    const d = /^decimal\((\d+),\s*(\d+)\)$/.exec(t);
    if (d) return { type: `DECIMAL(${d[1]},${d[2]})`, children: [] };
    if (!PRIM[t]) throw cannot(`a Delta column of type ${t} isn't read here`);
    return { type: PRIM[t], children: [] };
  }
  if (t.type === 'struct') {
    const children = t.fields.map(deltaField);
    return { type: `STRUCT(${children.map(c => `${qi(c.name)} ${c.type}`).join(', ')})`, children };
  }
  if (t.type === 'array') {
    const e = { name: 'element', physical: 'element', ...deltaType(t.elementType) };
    return { type: `${e.type}[]`, children: [e] };
  }
  if (t.type === 'map') {
    const k = { name: 'key', physical: 'key', ...deltaType(t.keyType) };
    const v = { name: 'value', physical: 'value', ...deltaType(t.valueType) };
    return { type: `MAP(${k.type}, ${v.type})`, children: [k, v] };
  }
  throw cannot(`a Delta column of type ${JSON.stringify(t)} isn't read here`);
}

// Z85, which Delta names a deletion vector's file with, and writes an inline one in.
const Z85 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#';
function z85(s) {
  const out = Buffer.alloc((s.length / 5) * 4);
  for (let i = 0; i < s.length; i += 5) {
    let n = 0;
    for (const ch of s.slice(i, i + 5)) n = n * 85 + Z85.indexOf(ch);
    out.writeUInt32BE(n >>> 0, (i / 5) * 4);
  }
  return out;
}
const uuidOf = b => { const h = b.toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };

// Where a deletion vector's .bin is: an absolute path ('p'), or one named by a Z85 UUID under an optional
// prefix folder ('u'). An inline one ('i') has none.
function dvFileOf(root, dv) {
  // The log's own word for where it is, read with the OneLake token: only on OneLake.
  if (dv.storageType === 'p') return assertOneLakeUrl(dv.pathOrInlineDv).replace(/^file:\/\/\//, '');
  if (dv.storageType === 'u') {
    const p = dv.pathOrInlineDv, prefix = p.slice(0, -20);
    return `${root}/${prefix ? `${prefix}/` : ''}deletion_vector_${uuidOf(z85(p.slice(-20)))}.bin`;
  }
  throw new Error(`a deletion vector stored as '${dv.storageType}' isn't read here`);
}

// A deletion vector as the blob DuckLake reads: its length, the magic and bitmap, a CRC. Sliced out of its .bin,
// where it is exactly that at its offset, or built around an inline one. `bins` keeps each .bin read: one holds
// many files' vectors, and over OneLake each read of it is a request.
async function deletionBlob(c, root, dv, bins = new Map()) {
  if (dv.storageType === 'i') {
    const data = z85(dv.pathOrInlineDv).subarray(0, dv.sizeInBytes);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(data));
    return Buffer.concat([len, data, crc]);
  }
  // As hex: a BLOB through the JSON row reader comes back as escaped text, not its bytes.
  const file = dvFileOf(root, dv);
  if (!bins.has(file)) bins.set(file, one(c, `SELECT hex(content) FROM read_blob(${q(file)})`).then(([hex]) => Buffer.from(hex, 'hex')));
  const b = await bins.get(file), at = dv.offset == null ? 1 : Number(dv.offset), size = b.readUInt32BE(at);
  if (size !== Number(dv.sizeInBytes)) throw new Error(`a deletion vector's size is ${size} in its file and ${dv.sizeInBytes} in the log`);
  return b.subarray(at, at + 4 + size + 4);
}

// A checkpoint writes a map as a list of key/value pairs.
const asObject = m => (Array.isArray(m) ? Object.fromEntries(m.map(x => [x.key, x.value])) : m || {});

// A deletion vector's descriptor, the same however the log wrote it: a checkpoint has every field, a commit some.
const dvOf = dv => (dv ? { storageType: dv.storageType, pathOrInlineDv: dv.pathOrInlineDv, offset: dv.offset == null ? null : Number(dv.offset),
  sizeInBytes: Number(dv.sizeInBytes), cardinality: Number(dv.cardinality) } : null);
// An add as it is kept between reads: what its file needs. Its column stats ride along for the sync that reads
// them and no further (not enumerable, so never in what is kept): the lake has them once the file is in it.
const addOf = a => {
  const s = a.stats ? JSON.parse(a.stats) : null;
  const add = { path: a.path, size: Number(a.size), partitionValues: a.partitionValues || {}, deletionVector: dvOf(a.deletionVector),
    records: s ? (s.numRecords ?? null) : (a.records ?? null) };
  if (s && s.minValues && s.maxValues) Object.defineProperty(add, 'stats', { value: { min: s.minValues, max: s.maxValues, nulls: s.nullCount || {} } });
  return add;
};

// A column's lowest or highest value in a file, as DuckLake keeps one (text), or null where the log's word can't
// be taken as a bound: a wrong one would skip a file that holds the rows asked for. Whole numbers and dates are
// exact. A timestamp is cut to milliseconds in the log, which leaves the lowest a bound and the highest short of
// one, so the highest is taken a millisecond later (`upper`). Not kept: a long past 2^53, which has lost digits
// as JSON, a string, cut at a length the table sets, and decimals and floats. A column without one is read as before.
const STAT_TYPES = new Set(['BIGINT', 'INTEGER', 'SMALLINT', 'TINYINT', 'DATE', 'TIMESTAMPTZ', 'TIMESTAMP']);
// 2024-01-02T03:04:05.123Z, as the log writes one.
const STAT_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]00:?00)?$/;
function statText(type, v, upper = false) {
  if (type === 'DATE') return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
  if (type === 'TIMESTAMPTZ' || type === 'TIMESTAMP') {
    const m = typeof v === 'string' ? STAT_TIME.exec(v) : null;
    // A column with a zone must say UTC. One without is the same clock time however it is written: Spark gives
    // it no zone, and delta-rs ends it with a Z.
    if (!m || (type === 'TIMESTAMPTZ' && !m[8])) return null;
    const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], Math.floor(Number(`0.${m[7] || 0}`) * 1000)) + (upper ? 1 : 0);
    // Years 1 to 9999 only, where the text below is what it looks like.
    if (!Number.isFinite(ms) || +m[1] < 1 || new Date(ms).getUTCFullYear() > 9999) return null;
    const text = new Date(ms).toISOString();   // 2024-01-02T03:04:05.124Z
    return `${text.slice(0, 10)} ${text.slice(11, 23)}${type === 'TIMESTAMPTZ' ? '+00' : ''}`;
  }
  return Number.isSafeInteger(v) ? String(v) : null;
}

// The commits' text, in their order: COMMITS_AT_ONCE at a time, each on a connection of its own, or in one read on `c`.
async function commitTexts(c, files, withConn) {
  if (!withConn || files.length < 2) {
    if (!files.length) return [];
    const texts = new Map((await rows(c, `SELECT filename, content FROM read_text([${files.map(q).join(', ')}])`))
      .map(t => [t.filename.replace(/\\/g, '/'), t.content]));
    return files.map(f => texts.get(f));
  }
  const out = new Array(files.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(COMMITS_AT_ONCE, files.length) }, () => withConn(async lc => {
    for (let i = next++; i < files.length; i = next++) out[i] = (await rows(lc, `SELECT content FROM read_text(${q(files[i])})`))[0].content;
  })));
  return out;
}

// What a table may ask of its readers that this one does. A feature not here changes what the log means in a way this
// file knows nothing of: a table with one is refused by its name.
const READER_FEATURES = new Set(['columnMapping', 'deletionVectors', 'timestampNtz', 'v2Checkpoint', 'vacuumProtocolCheck',
  'typeWidening', 'typeWidening-preview', 'variantType', 'variantType-preview', 'variantShredding', 'variantShredding-preview']);
function assertReadable(root, protocol) {
  if (!protocol) return;
  const unknown = (protocol.readerFeatures || []).filter(x => !READER_FEATURES.has(x));
  if (unknown.length) throw cannot(`${root} uses ${unknown.join(', ')}, which isn't read here`);
  if (Number(protocol.minReaderVersion) > 3) throw cannot(`${root} asks for Delta reader version ${protocol.minReaderVersion}, and this one is 3`);
}

// The checkpoints a log lists, by version: each a set of files that says the whole table, with how many it must have.
// A classic one, one in parts, and a V2 one with a UUID in its name can all be there for one version.
const CHECKPOINT = /^(\d{20})\.checkpoint(?:\.(\d{10})\.(\d{10})|\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}))?\.(parquet|json)$/i;
function addCheckpoint(checkpoints, m, file) {
  const v = Number(m[1]), kind = m[3] ? `parts ${m[3]}` : m[4] ? `uuid ${m[4]}` : 'classic';
  if (m[5].toLowerCase() === 'json' && !m[4]) return;
  if (!checkpoints.has(v)) checkpoints.set(v, new Map());
  const sets = checkpoints.get(v);
  if (!sets.has(kind)) sets.set(kind, { files: [], of: m[3] ? Number(m[3]) : 1, json: m[5].toLowerCase() === 'json' });
  sets.get(kind).files.push(file);
}
const wholeSet = sets => [...sets.entries()].filter(([, x]) => x.files.length === x.of).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, x]) => x)[0];

// A checkpoint's actions, a V2 one's sidecars included: the files that hold its adds, named by the checkpoint itself.
async function readCheckpoint(c, root, set, apply) {
  const sidecars = [];
  const take = a => {
    if (a.metaData) a.metaData.configuration = asObject(a.metaData.configuration);
    if (a.add) a.add.partitionValues = asObject(a.add.partitionValues);
    if (a.sidecar) sidecars.push(a.sidecar.path);
    apply(a);
  };
  const parquet = async (files, wanted) => {
    const list = `read_parquet([${files.map(q).join(', ')}], union_by_name = true)`;
    const there = new Set((await rows(c, `DESCRIBE SELECT * FROM ${list}`)).map(r => r.column_name));
    const cols = wanted.filter(x => there.has(x));
    if (!cols.length) return;
    for (const r of await rows(c, `SELECT ${cols.map(x => `to_json(${qi(x)}) AS ${qi(x)}`).join(', ')} FROM ${list} WHERE ${cols.map(x => `${qi(x)} IS NOT NULL`).join(' OR ')}`)) {
      const a = {};
      for (const x of cols) if (r[x] && r[x] !== 'null') a[x] = typeof r[x] === 'string' ? JSON.parse(r[x]) : r[x];
      take(a);
    }
  };
  if (set.json) {
    for (const text of await commitTexts(c, set.files)) for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const { add, metaData, protocol, sidecar } = JSON.parse(line);
      take({ ...(add && { add }), ...(metaData && { metaData }), ...(protocol && { protocol }), ...(sidecar && { sidecar }) });
    }
  } else await parquet(set.files, ['add', 'metaData', 'protocol', 'sidecar']);
  if (sidecars.length) {
    await parquet(sidecars.map(p => (isUrl(p) ? assertOneLakeUrl(p) : `${root}/_delta_log/_sidecars/${decodeURIComponent(p)}`)), ['add']);
  }
}

// DuckLake reads a partition column from the col=value folder a file is in, and there alone. A writer may put a file
// anywhere, with the value in the log only: that column would read as NULL, so such a table is refused.
const HIVE_NULL = '__HIVE_DEFAULT_PARTITION__';
const unescaped = v => { try { return decodeURIComponent(v); } catch (_) { return v; } };
function assertPartitionFolders(root, file, columns) {
  const folders = new Map(file.path.split('/').slice(0, -1).filter(p => p.includes('=')).map(p => [unescaped(p.slice(0, p.indexOf('='))), unescaped(p.slice(p.indexOf('=') + 1))]));
  columns.forEach((col, i) => {
    const said = file.partitionValues[i], there = folders.get(col.physical);
    const none = said == null || said === '';
    if (there === undefined || (col.type === 'VARCHAR' && (none ? there !== HIVE_NULL && there !== '' : there !== said))) {
      throw cannot(`${root} is partitioned by ${col.name}, and ${file.path} isn't in a folder that says its value, so it isn't read here`);
    }
  });
}

/**
 * A Delta table at its latest version, or at `version`, from its log alone. `root` is its folder, local or abfss://.
 * `from` and `base`: an earlier answer's `version` and `log`. Only the commits after `from` are read then, unless a
 * checkpoint is newer or the log doesn't go on from there: then it is read whole. `withConn(fn)` runs fn on a
 * connection of its own, so the commits are read at the same time.
 */
async function readDelta(c, root, { version: upTo = Infinity, from = null, base = null, withConn = null } = {}) {
  const listed = (await rows(c, `SELECT file FROM glob(${q(`${root}/_delta_log/*`)})`)).map(r => r.file.replace(/\\/g, '/'));
  const commits = new Map(), checkpoints = new Map();
  for (const f of listed) {
    const leaf = f.split('/').pop(), cp = CHECKPOINT.exec(leaf), commit = /^(\d{20})\.json$/.exec(leaf);
    if (cp && Number(cp[1]) <= upTo) addCheckpoint(checkpoints, cp, f);
    else if (commit && Number(commit[1]) <= upTo) commits.set(Number(commit[1]), f);
  }
  if (!commits.size && !checkpoints.size) throw new Error(`${root} has no Delta log`);
  const version = Math.max(...commits.keys(), ...checkpoints.keys());
  // The newest checkpoint with all its parts.
  const cpv = [...checkpoints.keys()].filter(v => wholeSet(checkpoints.get(v))).sort((a, b) => b - a)[0];
  const after = v => [...commits.keys()].filter(x => v === undefined || x > v).sort((a, b) => a - b);
  // The log goes on from `from`: every commit after it is there, and no checkpoint is newer. One that is lower now
  // started again: another table at the same path.
  const goesOn = !!base && Number.isInteger(from) && from <= version && (cpv === undefined || cpv <= from)
    && after(from).every((v, i) => v === from + 1 + i);
  // A file is its path and its deletion vector's id together, as Delta reconciles them: a remove that names no
  // deletion vector doesn't remove the add that has one.
  const idOf = x => {
    const dv = x.deletionVector;
    return dv ? `${x.path}\0${dv.storageType}${dv.pathOrInlineDv}${dv.offset == null ? '' : `@${dv.offset}`}` : x.path;
  };
  const live = new Map(), bins = new Map();
  let meta = null, protocol = null;
  const apply = a => {
    if (a.metaData) meta = a.metaData;
    if (a.protocol) protocol = a.protocol;
    if (a.remove) live.delete(idOf(a.remove));
    if (a.add) live.set(idOf(a.add), addOf(a.add));
  };
  if (goesOn) {
    meta = base.metaData;
    protocol = base.protocol || null;
    for (const a of base.adds) live.set(idOf(a), a);
  } else {
    // Every commit from the checkpoint, or from the first, to the last: with one gone, what it did isn't known.
    const next = cpv === undefined ? 0 : cpv + 1, left = after(cpv);
    const missing = left.findIndex((v, i) => v !== next + i);
    if (missing !== -1 || next + left.length - 1 !== version) throw new Error(`${root}'s log has no commit ${next + (missing === -1 ? left.length : missing)}, so what the table holds isn't known`);
    if (cpv !== undefined) await readCheckpoint(c, root, wholeSet(checkpoints.get(cpv)), apply);
  }
  const newer = after(goesOn ? from : cpv).map(v => commits.get(v));
  for (const text of await commitTexts(c, newer, withConn)) for (const line of text.split('\n')) if (line.trim()) apply(JSON.parse(line));
  if (!meta) throw new Error(`${root}'s log has no metadata`);
  assertReadable(root, protocol);
  const fields = JSON.parse(meta.schemaString).fields.map(deltaField);
  const partitionColumns = meta.partitionColumns || [];
  // The log keys a partition's value by the column's name in the files, which column mapping makes another one.
  const partitionFields = partitionColumns.map(k => fields.find(f => f.name === k) || { name: k, physical: k });
  const files = [...live.values()].map(a => {
    const values = partitionFields.map(p => a.partitionValues[p.physical] ?? a.partitionValues[p.name]);
    const file = {
      key: a.path,
      // The log's paths are URIs; the files' own names aren't.
      path: assertOneLakeUrl(decodeURIComponent(a.path)),
      size: a.size,
      records: a.records == null ? null : Number(a.records),
      partitionValues: values.map(v => (v != null ? String(v) : null)),
      deletes: a.deletionVector ? { count: a.deletionVector.cardinality, dv: a.deletionVector } : null,
      stats: a.stats || null,
    };
    assertPartitionFolders(root, file, partitionFields);
    return file;
  });
  return {
    format: 'delta', version, root, commitsRead: newer.length, whole: !goesOn, fields, partitionColumns, files,
    columnMapping: (meta.configuration && meta.configuration['delta.columnMapping.mode']) || 'none',
    // What the next read goes on from.
    log: { metaData: meta, protocol, adds: [...live.values()] },
    readDeletes: f => deletionBlob(c, root, f.deletes.dv, bins),
  };
}

// ---------------------------------------------------------------------------- Iceberg

// A field as a tree, each with its id: what an Iceberg column is known by, whatever it is called now. An element, a
// key and a value have ids too, and one name each in every file.
function icebergField(f) {
  if (f['initial-default'] != null) throw cannot(`the column ${f.name} has a default for rows written before it, which isn't read here`);
  return { id: f.id, name: f.name, physical: f.name, children: icebergChildren(f.type) };
}
const inner = (id, name, type) => ({ id, name, physical: name, role: true, children: icebergChildren(type) });
function icebergChildren(t) {
  if (!t || typeof t !== 'object') return [];
  if (t.type === 'struct') return t.fields.map(icebergField);
  if (t.type === 'list') return [inner(t['element-id'], 'element', t.element)];
  if (t.type === 'map') return [inner(t['key-id'], 'key', t.key), inner(t['value-id'], 'value', t.value)];
  return [];
}
const everyField = fields => fields.flatMap(f => [f, ...everyField(f.children)]);

// Whether a column was ever renamed, or a name ever given to another column: then a file's column can't be found by
// the name it has now, and each file's own footer is asked.
function namesMoved(schemas) {
  const names = new Map(), ids = new Map();
  const walk = (parent, fields) => {
    for (const f of fields) {
      const at = `${parent}/${f.name}`;
      if ((names.get(f.id) ?? f.name) !== f.name || (ids.get(at) ?? f.id) !== f.id) return true;
      names.set(f.id, f.name); ids.set(at, f.id);
      if (walk(f.id, f.children)) return true;
    }
    return false;
  };
  return schemas.some(fields => walk('', fields));
}

// What each data file calls each of the table's columns, by the column's id: from the field ids in its footer, or, in
// a file written without them, the names the column has had. One the file hasn't got is named as nothing in it is.
async function namesInFiles(c, fields, schemas, mappingText, paths) {
  const known = new Map();
  const add = (id, name) => { if (!known.has(id)) known.set(id, new Set()); known.get(id).add(name); };
  const mapped = list => { for (const m of list || []) { for (const n of m.names || []) add(m['field-id'], n); mapped(m.fields); } };
  if (mappingText) mapped(JSON.parse(mappingText));
  else for (const s of schemas) for (const f of everyField(s)) add(f.id, f.name);
  const footers = new Map();
  for (const r of await rows(c, `SELECT file_name, name, field_id FROM parquet_schema([${paths.map(q).join(', ')}])`)) {
    const file = r.file_name.replace(/\\/g, '/');
    if (!footers.has(file)) footers.set(file, { byId: new Map(), names: new Set() });
    const at = footers.get(file);
    if (r.field_id != null) at.byId.set(Number(r.field_id), r.name);
    at.names.add(r.name);
  }
  return new Map(paths.map(p => {
    const at = footers.get(p.replace(/\\/g, '/'));
    if (!at) throw new Error(`the columns of ${p} could not be read`);
    return [p, new Map(everyField(fields).filter(f => !f.role).map(f => {
      const there = at.byId.size ? at.byId.get(f.id) : [...(known.get(f.id) || [])].find(n => at.names.has(n));
      return [f.id, there ?? `__not_in_this_file_${f.id}`];
    }))];
  }));
}

/** An Iceberg table at the snapshot its metadata file names. Its own position-delete files serve as they are. */
async function readIceberg(c, metadataLocation, { allow = async () => {} } = {}) {
  const schema = await rows(c, `DESCRIBE SELECT * FROM iceberg_scan(${q(metadataLocation)})`);
  // The table's folder and its manifest lists, where its metadata file says they are, said to the engine before
  // iceberg_metadata reads them. Fabric writes them by the workspace's GUID, a OneLake place other than the name
  // the metadata file was found by, and the storage secret goes only where it was told (sql.js): unsaid, they
  // were asked for with no token, and OneLake answered Unauthorized.
  const [{ content }] = await rows(c, `SELECT content FROM read_text(${q(metadataLocation)})`);
  const meta = JSON.parse(content);
  await allow([meta.location, ...(meta.snapshots || []).map(s => s['manifest-list'])].filter(Boolean).map(String));
  const listed = await rows(c, `SELECT content, file_path, record_count FROM iceberg_metadata(${q(metadataLocation)}) WHERE status <> 'DELETED'`);
  // What the manifests name is read with the OneLake token, here and by every statement after: only on OneLake.
  for (const m of listed) assertOneLakeUrl(m.file_path);
  // And said to the engine before they are read: the storage secret goes only where it was told (sql.js).
  await allow(listed.map(m => m.file_path));
  const sizes = listed.length
    ? new Map((await rows(c, `SELECT filename, size FROM read_blob([${listed.map(m => q(m.file_path)).join(', ')}])`)).map(r => [r.filename, Number(r.size)]))
    : new Map();
  // Anything else says which rows are gone in a way that isn't applied here, equality deletes above all.
  const other = listed.find(m => m.content !== 'DATA' && m.content !== 'POSITION_DELETES');
  if (other) throw cannot(`${metadataLocation} has ${String(other.content).toLowerCase().replace(/_/g, ' ')}, which aren't read here: the rows they delete would come back`);
  const data = listed.filter(m => m.content === 'DATA'), dels = listed.filter(m => m.content === 'POSITION_DELETES');
  const deletes = new Map();
  if (dels.length) {
    for (const r of await rows(c, `SELECT filename AS del, file_path AS data, count(*)::BIGINT AS n FROM read_parquet([${dels.map(d => q(d.file_path)).join(', ')}], filename = true) GROUP BY ALL`)) {
      if (!deletes.has(r.data)) deletes.set(r.data, []);
      deletes.get(r.data).push({ path: r.del, count: Number(r.n), size: sizes.get(r.del) });
    }
  }
  // What the snapshot says it holds: its data files' rows less the positions its delete files name. Null when its
  // summary doesn't say, or counts equality deletes.
  const current = (meta.snapshots || []).find(s => String(s['snapshot-id']) === String(meta['current-snapshot-id']));
  const summary = (current && current.summary) || {};
  const total = Number(summary['total-records']), posDeletes = Number(summary['total-position-deletes'] || 0);
  const liveRows = Number.isFinite(total) && !Number(summary['total-equality-deletes'] || 0) ? total - posDeletes : null;
  const schemas = (meta.schemas || [meta.schema]).filter(Boolean).map(x => ({ id: x['schema-id'], fields: x.fields.map(icebergField) }));
  // The schema DuckDB read the table by: the current one, or its snapshot's.
  const named = x => x && x.fields.length === schema.length && x.fields.every((f, i) => f.name === schema[i].column_name);
  const now = [meta['current-schema-id'], current && current['schema-id']].map(id => schemas.find(x => x.id === id)).concat(schemas).find(named);
  if (!now) throw new Error(`${metadataLocation} has no schema with the columns DuckDB reads`);
  const history = schemas.map(x => x.fields);
  const sources = data.length && namesMoved(history)
    ? await namesInFiles(c, now.fields, history, (meta.properties || {})['schema.name-mapping.default'], data.map(d => d.file_path)) : new Map();
  return {
    format: 'iceberg', version: metadataLocation, root: null, partitionColumns: [], columnMapping: 'none', liveRows, whole: true,
    fields: now.fields.map((f, i) => ({ ...f, type: schema[i].column_type })),
    files: data.map(d => ({ key: d.file_path, path: d.file_path, size: sizes.get(d.file_path), records: Number(d.record_count),
      partitionValues: [], deletes: deletes.has(d.file_path) ? { parquet: deletes.get(d.file_path) } : null,
      sources: sources.get(d.file_path) || null })),
  };
}

// ---------------------------------------------------------------------------- DuckLake

// A column by what it is, not what it is called: its id, or its name in the files, and its children's.
const identity = f => [f.id ?? f.physical, f.children.map(identity)];
const shapeOf = state => ({ partitions: state.partitionColumns,
  columns: state.fields.map(f => ({ name: f.name, type: f.type, is: JSON.stringify(identity(f)) })) });
/** Whether a lake table made with `kept` (syncedOf's shape) can't be brought to `state`, but for columns added at the end. */
function mustRemake(kept, state) {
  if (!kept || kept.reader !== READER) return true;
  const was = kept.shape, is = shapeOf(state);
  return JSON.stringify(was.partitions) !== JSON.stringify(is.partitions) || was.columns.length > is.columns.length
    || was.columns.some((x, i) => JSON.stringify(x) !== JSON.stringify(is.columns[i]));
}
async function shapeKept(c, name) {
  const [r] = await rows(c, `SELECT lake, reader, shape FROM ${SHAPES} WHERE name = ${q(name)}`);
  return r ? { lake: r.lake, reader: Number(r.reader), shape: JSON.parse(r.shape) } : null;
}

/**
 * The DuckLake table `name` in catalog `lake`, brought to `state` in one snapshot. Its name in the lake is in the
 * answer (`lake`): another one after its columns changed in a way a lake table can't follow.
 * @param {object} c          a DuckDB connection with the lake attached as `lake`
 * @param {string} name
 * @param {object} state      readDelta's or readIceberg's answer
 * @param {object} o
 * @param {string} o.dvDir    where a deletion vector's own file is written: a local folder the engine may read
 * @param {(url: string, size: number) => string|null} [o.held]  a file's local copy, if it has one here, so it goes on
 *   being read from here (tableservice.js)
 * @param {object} [o.synced]  where `state` came from, noted in studio_synced in the same transaction:
 *   { folder, location, listed, uuid, check }. `check`: its rows are counted next, and it isn't to be read before
 */
async function syncTable(c, name, state, { dvDir, held = null, synced = null }) {
  const started = Date.now();
  const kept0 = await shapeKept(c, name);
  let lake = kept0 ? kept0.lake : name, replaced = null;
  const tableId = async () => (await one(c, `SELECT table_id FROM ${META}.ducklake_table WHERE table_name = ${q(lake)} AND end_snapshot IS NULL`))[0];
  let tid = await tableId();
  if (tid !== undefined && mustRemake(kept0, state)) {
    replaced = lake;
    const [at] = await one(c, `SELECT max(snapshot_id) FROM ${META}.ducklake_snapshot`);
    lake = `${name}_${at}`;
    // Until it is whole it is one to drop, so one left by a process that died is.
    await c.run(`INSERT OR REPLACE INTO ${GONE} VALUES (${q(lake)}, ${Date.now()})`);
    tid = undefined;
  }
  if (tid === undefined) {
    await c.run(`CREATE TABLE lake.${qi(lake)} (${state.fields.map(f => `${qi(f.name)} ${f.type}`).join(', ')})`);
    tid = await tableId();
    if (state.partitionColumns.length) await c.run(`ALTER TABLE lake.${qi(lake)} SET PARTITIONED BY (${state.partitionColumns.map(qi).join(', ')})`);
    if (state.root) await c.run(`UPDATE ${META}.ducklake_table SET path = ${q(`${state.root}/`)}, path_is_relative = false WHERE table_id = ${tid}`);
  } else {
    // Columns added at the end: any other change made the table again above.
    const have = new Set((await rows(c, `SELECT column_name AS name FROM ${META}.ducklake_column WHERE table_id = ${tid} AND end_snapshot IS NULL AND parent_column IS NULL`)).map(h => h.name));
    for (const f of state.fields) if (!have.has(f.name)) await c.run(`ALTER TABLE lake.${qi(lake)} ADD COLUMN ${qi(f.name)} ${f.type}`);
  }
  const cols = await rows(c, `SELECT column_id, column_name, parent_column FROM ${META}.ducklake_column WHERE table_id = ${tid} AND end_snapshot IS NULL ORDER BY column_order`);
  const [pid] = await one(c, `SELECT partition_id FROM ${META}.ducklake_partition_info WHERE table_id = ${tid} AND end_snapshot IS NULL`);

  // A file stays when it is still live with the same deletes. A deletion vector's file is named by its
  // descriptor, so what it would be is known without reading it.
  const dvFile = f => `${dvDir}/${createHash('sha256').update(JSON.stringify(f.deletes.dv)).digest('hex').slice(0, 32)}.puffin`;
  // An Iceberg data file with several position-delete files (an UPDATE, then a DELETE: each writes one): DuckLake
  // takes one delete file a data file, and given two it read the file once for each. So they are one file here,
  // named by the data file and theirs: every position any of them deletes, as Iceberg means them.
  const manyDeletes = f => !!(f.deletes && f.deletes.parquet && f.deletes.parquet.length > 1);
  const mergedFile = f => `${dvDir}/${createHash('sha256').update(JSON.stringify([f.path, f.deletes.parquet.map(d => d.path).sort()])).digest('hex').slice(0, 32)}.parquet`;
  const wantDeletes = f => (f.deletes && f.deletes.dv ? dvFile(f) : manyDeletes(f) ? mergedFile(f)
    : f.deletes && f.deletes.parquet ? f.deletes.parquet.map(d => d.path).sort().join('|') : '');
  // A file by where it is on OneLake: a Delta table's path is its own, and another table can have the same one.
  const urlOf = f => (state.root != null && !isUrl(f.path) ? `${state.root}/${f.path}` : f.path);
  const localOf = new Map(state.files.map(f => [f, held ? held(urlOf(f), f.size) : null]));
  const live = await rows(c, `SELECT data_file_id, path, path_is_relative FROM ${META}.ducklake_data_file WHERE table_id = ${tid} AND end_snapshot IS NULL`);
  const deletesOf = new Map((await rows(c, `SELECT data_file_id, string_agg(path, '|' ORDER BY path) AS p FROM ${META}.ducklake_delete_file WHERE table_id = ${tid} AND end_snapshot IS NULL GROUP BY 1`)).map(r => [r.data_file_id, r.p]));
  const want = new Map(state.files.flatMap(f => [[urlOf(f), f], ...(localOf.get(f) ? [[localOf.get(f), f]] : [])]));
  const kept = new Set(), ended = [];
  for (const r of live) {
    const f = want.get(r.path_is_relative ? `${state.root}/${r.path}` : r.path);
    if (f && !kept.has(f.key) && (deletesOf.get(r.data_file_id) || '') === wantDeletes(f)) kept.add(f.key);
    else ended.push(r.data_file_id);
  }
  const added = state.files.filter(f => !kept.has(f.key));
  // What is known of the table once it is whole, with the files in one transaction.
  const settle = async () => {
    await c.run(`INSERT OR REPLACE INTO ${SHAPES} VALUES (${q(name)}, ${q(lake)}, ${READER}, ${q(JSON.stringify(shapeOf(state)))})`);
    await c.run(`DELETE FROM ${GONE} WHERE lake = ${q(lake)}`);
    if (replaced) await c.run(`INSERT OR REPLACE INTO ${GONE} VALUES (${q(replaced)}, ${Date.now()})`);
    await noteSynced(c, name, state, synced);
  };
  const inOne = async fn => {
    await c.run('BEGIN');
    try { await fn(); await c.run('COMMIT'); }
    catch (e) { await c.run('ROLLBACK').catch(() => {}); throw e; }
  };
  if (!added.length && !ended.length) {
    await inOne(settle);
    return { tableId: tid, lake, added: 0, ended: 0, ms: Date.now() - started };
  }
  const blobs = new Map();
  for (const f of added) if (f.deletes && f.deletes.dv) blobs.set(f.key, await state.readDeletes(f));
  for (const f of added) {
    if (!manyDeletes(f)) continue;
    const file = mergedFile(f);
    mkdirSync(dvDir, { recursive: true });
    // Named by what is in it, and written whole or not at all: one there already may be open under a statement.
    if (!existsSync(file)) await c.run(`COPY (SELECT DISTINCT file_path, pos FROM read_parquet([${f.deletes.parquet.map(d => q(d.path)).join(', ')}])
      WHERE file_path = ${q(f.path)} ORDER BY pos) TO ${q(file)} (FORMAT parquet)`);
    const [count] = await one(c, `SELECT count(*)::BIGINT FROM read_parquet(${q(file)})`);
    f.deletes = { parquet: [{ path: file, count: Number(count), size: statSync(file).size }] };
  }

  await inOne(async () => {
    // The name map's id comes from the file ids, as DuckLake's own do: it loads the maps from the next file id it has seen,
    // so a smaller id is never found in a process that has read the lake before.
    const [snap, mid, nextRow] = await one(c, `SELECT s.snapshot_id + 1,
      greatest(s.next_file_id, (SELECT coalesce(max(mapping_id), -1) + 1 FROM ${META}.ducklake_column_mapping)),
      coalesce((SELECT next_row_id FROM ${META}.ducklake_table_stats WHERE table_id = ${tid}), 0)
      FROM ${META}.ducklake_snapshot s ORDER BY s.snapshot_id DESC LIMIT 1`);
    // One name mapping for all the files that call the columns the same: every one, but for an Iceberg table's files
    // from before and after a rename.
    const mapKey = f => (f.sources ? JSON.stringify([...f.sources]) : '');
    const maps = new Map();
    for (const f of added) if (!maps.has(mapKey(f))) maps.set(mapKey(f), { id: Number(mid) + maps.size, sources: f.sources || null });
    const firstFile = Number(mid) + Math.max(1, maps.size);
    const deleteFiles = added.reduce((n, f) => n + (f.deletes ? (f.deletes.parquet ? f.deletes.parquet.length : 1) : 0), 0);
    await c.run(`INSERT INTO ${META}.ducklake_snapshot SELECT snapshot_id + 1, now(), schema_version, next_catalog_id, ${firstFile + added.length + deleteFiles}
      FROM ${META}.ducklake_snapshot ORDER BY snapshot_id DESC LIMIT 1`);
    await c.run(`INSERT INTO ${META}.ducklake_snapshot_changes VALUES (${snap}, ${q(`inserted_into_table:${tid},deleted_from_table:${tid}`)}, 'onelake-studio', ${q(`${state.format} ${state.version}`)}, NULL)`);
    if (ended.length) {
      await c.run(`UPDATE ${META}.ducklake_data_file SET end_snapshot = ${snap} WHERE data_file_id IN (${ended.join(', ')})`);
      await c.run(`UPDATE ${META}.ducklake_delete_file SET end_snapshot = ${snap} WHERE end_snapshot IS NULL AND data_file_id IN (${ended.join(', ')})`);
    }
    // Each column by its name in the files, a Delta partition column by its folder.
    const children = new Map();
    for (const col of cols) {
      const p = col.parent_column == null ? null : String(col.parent_column);
      if (!children.has(p)) children.set(p, []);
      children.get(p).push(col);
    }
    for (const { id: map, sources } of maps.values()) {
      const mapping = [];
      const walk = (parent, parentSeq, fields) => {
        for (const col of children.get(parent) || []) {
          const f = fields.find(x => x.name === col.column_name) || { physical: col.column_name, children: [] };
          const seq = mapping.length;
          const partition = parent === null && state.format === 'delta' && state.partitionColumns.includes(col.column_name);
          const source = (!f.role && sources && sources.get(f.id)) || f.physical;
          mapping.push(`(${map}, ${seq}, ${q(source)}, ${col.column_id}, ${parentSeq == null ? 'NULL' : parentSeq}, ${partition})`);
          walk(String(col.column_id), seq, f.children);
        }
      };
      walk(null, null, state.fields);
      await c.run(`INSERT INTO ${META}.ducklake_column_mapping VALUES (${map}, ${tid}, 'map_by_name')`);
      await c.run(`INSERT INTO ${META}.ducklake_name_mapping VALUES ${mapping.join(', ')}`);
    }

    let id = firstFile, rowId = Number(nextRow);
    const dataRows = [], partitionRows = [], deleteRows = [], statRows = [];
    // The columns a file's stats can be kept for: at the top, of an exact type, and in the file (a partition
    // column isn't). By their name in the files, as the log's stats name them.
    const statCols = cols.filter(col => col.parent_column == null).map(col => {
      const f = state.fields.find(x => x.name === col.column_name);
      return f && STAT_TYPES.has(f.type) && !state.partitionColumns.includes(f.name) ? { id: col.column_id, physical: f.physical, type: f.type } : null;
    }).filter(Boolean);
    for (const f of added) {
      const me = id++, local = localOf.get(f);
      let records = f.records;
      if (records == null) [records] = await one(c, `SELECT sum(num_rows)::BIGINT FROM parquet_file_metadata(${q(local || urlOf(f))})`);
      if (f.size == null) throw new Error(`${name}: ${f.path} has no size`);
      const relative = !local && state.root != null && !isUrl(f.path);
      dataRows.push(`(${me}, ${tid}, ${snap}, ${q(local || f.path)}, ${relative}, 'parquet', ${Number(records)}, ${f.size}, NULL, ${rowId}, ${pid == null ? 'NULL' : pid}, ${maps.get(mapKey(f)).id})`);
      rowId += Number(records);
      f.partitionValues.forEach((v, i) => partitionRows.push(`(${me}, ${tid}, ${i}, ${v == null ? 'NULL' : q(v)})`));
      if (f.stats) for (const s of statCols) {
        const min = statText(s.type, f.stats.min[s.physical]), max = statText(s.type, f.stats.max[s.physical], true);
        if (min == null || max == null) continue;
        const nulls = Number.isSafeInteger(f.stats.nulls[s.physical]) ? f.stats.nulls[s.physical] : null;
        statRows.push(`(${me}, ${tid}, ${s.id}, ${nulls == null ? 'NULL' : Number(records) - nulls}, ${nulls == null ? 'NULL' : nulls}, ${q(min)}, ${q(max)})`);
      }
      if (f.deletes && f.deletes.dv) {
        const blob = blobs.get(f.key), file = dvFile(f);
        mkdirSync(dvDir, { recursive: true });
        if (!existsSync(file) || statSync(file).size !== blob.length) writeFileSync(file, blob);
        deleteRows.push(`(${id++}, ${tid}, ${snap}, ${me}, ${q(file)}, false, 'puffin', ${f.deletes.count}, ${blob.length}, 0)`);
      }
      for (const d of (f.deletes && f.deletes.parquet) || [])
        deleteRows.push(`(${id++}, ${tid}, ${snap}, ${me}, ${q(d.path)}, false, 'parquet', ${d.count}, ${d.size}, NULL)`);
    }
    if (dataRows.length) await c.run(`INSERT INTO ${META}.ducklake_data_file (data_file_id, table_id, begin_snapshot, path, path_is_relative, file_format,
      record_count, file_size_bytes, footer_size, row_id_start, partition_id, mapping_id) VALUES ${dataRows.join(', ')}`);
    if (partitionRows.length) await c.run(`INSERT INTO ${META}.ducklake_file_partition_value VALUES ${partitionRows.join(', ')}`);
    if (statRows.length) await c.run(`INSERT INTO ${META}.ducklake_file_column_stats (data_file_id, table_id, column_id, value_count, null_count,
      min_value, max_value) VALUES ${statRows.join(', ')}`);
    if (deleteRows.length) await c.run(`INSERT INTO ${META}.ducklake_delete_file (delete_file_id, table_id, begin_snapshot, data_file_id, path,
      path_is_relative, format, delete_count, file_size_bytes, footer_size) VALUES ${deleteRows.join(', ')}`);
    const [count, bytes] = await one(c, `SELECT coalesce(sum(record_count), 0), coalesce(sum(file_size_bytes), 0) FROM ${META}.ducklake_data_file WHERE table_id = ${tid} AND end_snapshot IS NULL`);
    await c.run(`DELETE FROM ${META}.ducklake_table_stats WHERE table_id = ${tid}`);
    await c.run(`INSERT INTO ${META}.ducklake_table_stats VALUES (${tid}, ${count}, ${rowId}, ${bytes})`);
    await settle();
  });
  return { tableId: tid, lake, added: added.length, ended: ended.length, ms: Date.now() - started };
}

/**
 * Attaches the lake: its metadata a DuckDB file of its own, its data path remote (see the header). Before the
 * lockdown, which leaves nothing to attach with.
 */
async function attachLake(c, metadataFile) {
  // Never written to: every table names its own folder. Remote only so DuckLake keeps remote paths remote.
  await c.run(`ATTACH ${q(`ducklake:${metadataFile}`)} AS lake (DATA_PATH ${q(`${DFS_ORIGIN}/unused/`)}, DATA_INLINING_ROW_LIMIT 0, METADATA_CATALOG ${q(META)})`);
  await c.run(`CREATE TABLE IF NOT EXISTS ${SYNCED} (name VARCHAR PRIMARY KEY, folder VARCHAR, format VARCHAR, location VARCHAR,
    version VARCHAR, listed VARCHAR, uuid VARCHAR, log VARCHAR, synced_at BIGINT)`);
  await c.run(`CREATE TABLE IF NOT EXISTS ${SHAPES} (name VARCHAR PRIMARY KEY, lake VARCHAR, reader INTEGER, shape VARCHAR)`);
  await c.run(`CREATE TABLE IF NOT EXISTS ${REFUSED} (name VARCHAR PRIMARY KEY, location VARCHAR, why VARCHAR, reader INTEGER)`);
  await c.run(`CREATE TABLE IF NOT EXISTS ${GONE} (lake VARCHAR PRIMARY KEY, since BIGINT)`);
}

// ---------------------------------------------------------------------------- What was synced

// Bound, not spliced: a big table's log is megabytes of text.
async function noteSynced(c, name, state, s) {
  if (!s) return;
  await c.run(`INSERT OR REPLACE INTO ${SYNCED} VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::BIGINT)`, [
    name, String(s.folder), state.format, s.location == null ? null : String(s.location), String(state.version),
    s.listed ? JSON.stringify(s.listed) : null, s.uuid == null ? null : String(s.uuid),
    state.log ? JSON.stringify(state.log) : null, String(Date.now())]);
  if (s.check) await refuseTable(c, name, s.location, null);
  else await allowTable(c, name);
}
const text = v => (v == null ? 'NULL' : q(v));
/** Table `name` isn't to be read, at this metadata location, and why. */
const refuseTable = (c, name, location, why) =>
  c.run(`INSERT OR REPLACE INTO ${REFUSED} VALUES (${q(name)}, ${text(location)}, ${text(why)}, ${READER})`);
const allowTable = (c, name) => c.run(`DELETE FROM ${REFUSED} WHERE name = ${q(name)}`);
const syncedRow = r => ({ name: r.name, lake: r.lake || r.name, current: Number(r.reader) === READER, folder: r.folder, format: r.format, location: r.location,
  version: r.version, listed: r.listed ? JSON.parse(r.listed) : null, uuid: r.uuid, syncedAt: Number(r.synced_at) });
/** What table `name` was last synced from, its log and the shape it was made with included, or null. */
async function syncedOf(c, name) {
  const [r] = await rows(c, `SELECT s.*, h.lake, h.reader FROM ${SYNCED} s LEFT JOIN ${SHAPES} h USING (name) WHERE s.name = ${q(name)}`);
  return r ? { ...syncedRow(r), log: r.log ? JSON.parse(r.log) : null, kept: await shapeKept(c, name) } : null;
}
/** The same without its log, which for a big table is megabytes to parse, and whether it is refused: { synced, refused }. */
async function syncedBrief(c, name) {
  const [r] = await rows(c, `SELECT n.name, s.* EXCLUDE (name, log), h.lake, h.reader, r.name IS NOT NULL AS is_refused, r.location AS refused_at, r.why
    FROM (SELECT ${q(name)} AS name) n LEFT JOIN ${SYNCED} s ON s.name = n.name LEFT JOIN ${SHAPES} h ON h.name = n.name
    LEFT JOIN ${REFUSED} r ON r.name = n.name AND r.reader = ${READER}`);
  return { synced: r.folder == null ? null : syncedRow(r), refused: r.is_refused ? { location: r.refused_at, why: r.why } : null };
}
/** Every table in the lake and what it was last synced from, without the logs. One refused was looked at where it was refused. */
async function syncedAll(c) {
  return (await rows(c, `SELECT s.* EXCLUDE (log, location), coalesce(r.location, s.location) AS location, h.lake, h.reader
    FROM ${SYNCED} s LEFT JOIN ${SHAPES} h ON h.name = s.name LEFT JOIN ${REFUSED} r ON r.name = s.name AND r.reader = ${READER} ORDER BY s.name`)).map(syncedRow);
}
/** Lake tables replaced more than `graceMs` ago, dropped: a statement found its table's name before that, or not at all. */
async function dropReplaced(c, graceMs) {
  const old = (await rows(c, `SELECT lake FROM ${GONE} WHERE since <= ${Date.now() - graceMs}`)).map(r => r.lake);
  for (const lake of old) {
    const ids = (await rows(c, `SELECT DISTINCT table_id FROM ${META}.ducklake_table WHERE table_name = ${q(lake)}`)).map(r => r.table_id);
    await c.run(`DROP TABLE IF EXISTS lake.${qi(lake)}`);
    // Its files end with it, so a copy only it named is one to delete (tableservice.js tidy).
    if (ids.length) for (const t of ['ducklake_data_file', 'ducklake_delete_file']) {
      await c.run(`UPDATE ${META}.${t} SET end_snapshot = (SELECT max(snapshot_id) FROM ${META}.ducklake_snapshot) WHERE end_snapshot IS NULL AND table_id IN (${ids.join(', ')})`);
    }
    await c.run(`DELETE FROM ${GONE} WHERE lake = ${q(lake)}`);
  }
  return old.length;
}

/** Each lake table's folder, how many data files its snapshot has, and how many of them are still only on OneLake. */
async function localAll(c) {
  return (await rows(c, `SELECT s.folder, count(f.data_file_id)::INTEGER AS files,
      count(f.data_file_id) FILTER (WHERE f.path_is_relative OR f.path LIKE 'abfs%')::INTEGER AS remote
    FROM ${SYNCED} s LEFT JOIN ${SHAPES} h ON h.name = s.name
    JOIN ${META}.ducklake_table t ON t.table_name = coalesce(h.lake, s.name) AND t.end_snapshot IS NULL
    LEFT JOIN ${META}.ducklake_data_file f ON f.table_id = t.table_id AND f.end_snapshot IS NULL
    GROUP BY s.folder`)).map(r => ({ folder: r.folder, files: Number(r.files), remote: Number(r.remote) }));
}

/**
 * The DuckLake snapshot and approximate live row count of each lake table, by name, from DuckLake's own metadata
 * tables (no data files read). A table the lake doesn't have is left out.
 */
async function tableMetaOf(c, names) {
  if (!names.length) return {};
  const out = {};
  for (const r of await rows(c, `SELECT t.table_name AS name, max(x.s)::BIGINT AS snap,
      CASE WHEN s.record_count IS NULL THEN NULL
        ELSE greatest(0, s.record_count - coalesce(d.deleted, 0))::BIGINT END AS rows
      FROM ${META}.ducklake_table t JOIN (
        SELECT table_id, begin_snapshot AS s FROM ${META}.ducklake_table
        UNION ALL SELECT table_id, begin_snapshot FROM ${META}.ducklake_data_file
        UNION ALL SELECT table_id, end_snapshot FROM ${META}.ducklake_data_file WHERE end_snapshot IS NOT NULL
        UNION ALL SELECT table_id, begin_snapshot FROM ${META}.ducklake_delete_file
        UNION ALL SELECT table_id, end_snapshot FROM ${META}.ducklake_delete_file WHERE end_snapshot IS NOT NULL) x
        ON x.table_id = t.table_id
      LEFT JOIN ${META}.ducklake_table_stats s ON s.table_id = t.table_id
      LEFT JOIN (SELECT table_id, sum(delete_count)::BIGINT AS deleted
        FROM ${META}.ducklake_delete_file WHERE end_snapshot IS NULL GROUP BY table_id) d
        ON d.table_id = t.table_id
      WHERE t.end_snapshot IS NULL AND t.table_name IN (${names.map(q).join(', ')})
      GROUP BY t.table_name, s.record_count, d.deleted`)) {
    out[r.name] = { snap: Number(r.snap), rows: r.rows == null ? null : Number(r.rows) };
  }
  return out;
}

/**
 * The DuckLake snapshot each lake table is at: the last one that changed it (made it, or added or ended a data file
 * or a delete file of it), by name. A table the lake doesn't have is left out. What a fact read from a table's rows
 * holds for: while its snapshot stays, so do its rows.
 */
async function snapshotsOf(c, names) {
  const meta = await tableMetaOf(c, names);
  return Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, v.snap]));
}

module.exports = { readDelta, readIceberg, syncTable, mustRemake, refuseTable, allowTable, dropReplaced, attachLake, syncedOf, syncedBrief, syncedAll, localAll, snapshotsOf, tableMetaOf, rows, META };
