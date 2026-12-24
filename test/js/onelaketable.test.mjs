// The lake on local Delta tables (test/fixtures/lake/make_tables.py, written by the workflow into LAKE_FIXTURES):
// every case registered from its log alone and read through DuckLake gives delta_scan's rows; a table followed
// commit by commit stays equal; and the table service brings files here, swaps them, and lets the right ones go.
// Without LAKE_FIXTURES (npm test, which has no DuckDB) it is skipped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { readFileSync, copyFileSync, existsSync, statSync, mkdirSync, cpSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const FIXTURES = process.env.LAKE_FIXTURES;
const skip = !FIXTURES && "LAKE_FIXTURES is not set: the lake is tested by its own workflow";
// The lake's workflow sets NO_SKIP: there, nothing to read is a failure.
if (skip && process.env.NO_SKIP) throw new Error(skip);
const require = createRequire(import.meta.url);
const H = skip ? null : await import("./lake-helpers.mjs");
const { readDelta, readIceberg, syncTable, syncedBrief, refuseTable, dropReplaced, snapshotsOf, tableMetaOf, META } = require("../../core/lake/onelaketable.js");
const { createTableService, openedSince } = require("../../core/lake/tableservice.js");
const MAKE = new URL("../fixtures/lake/make_tables.py", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const fwd = p => p.replace(/\\/g, "/");

const cases = skip ? {} : JSON.parse(readFileSync(join(FIXTURES, "cases.json"), "utf8"));

test("every case delta-rs could write was written", { skip }, () => {
  const refused = Object.entries(cases).filter(([, v]) => !v.made);
  assert.deepEqual(refused, [], "a case not written is a broken generator");
});

for (const [name, info] of Object.entries(cases)) {
  test(`${name}: through DuckLake, the same rows as delta_scan`, { skip: skip || (!info.made && `not written: ${info.why}`) }, async () => {
    const lake = await H.openLake();
    try {
      const root = fwd(join(FIXTURES, name));
      const state = await readDelta(lake.c, root);
      const r = await syncTable(lake.c, name, state, { dvDir: lake.dvDir });
      assert.equal(r.added, state.files.length);
      const names = state.fields.map(f => f.name);
      const same = await H.sameRows(lake.c, `lake.${H.qi(name)}`, `delta_scan(${H.q(root)})`, names);
      assert.deepEqual(same, { rows: same.rows, onlyInFirst: 0, onlyInSecond: 0 }, `${name}: ${JSON.stringify(same)}`);
      // A second sync with nothing new changes nothing.
      assert.equal((await syncTable(lake.c, name, await readDelta(lake.c, root), { dvDir: lake.dvDir })).added, 0);
    } finally { lake.close(); }
  });
}

// A file's column stats are in the lake (whole numbers and dates), so a filter skips files. A wrong bound would
// lose rows with no error: every bound kept is asked for, and just past it, against delta_scan.
for (const [name, info] of Object.entries(cases)) {
  test(`${name}: a filter on a column with kept stats gives delta_scan's rows`, { skip: skip || (!info.made && `not written: ${info.why}`) }, async () => {
    const lake = await H.openLake();
    try {
      const root = fwd(join(FIXTURES, name));
      await syncTable(lake.c, name, await readDelta(lake.c, root), { dvDir: lake.dvDir });
      const kept = await H.rowsOf(lake.c, `SELECT DISTINCT c.column_name AS col, c.column_type AS type, s.min_value AS lo, s.max_value AS hi
        FROM ${META}.ducklake_file_column_stats s JOIN ${META}.ducklake_column c ON c.column_id = s.column_id AND c.table_id = s.table_id AND c.end_snapshot IS NULL
        JOIN ${META}.ducklake_table t ON t.table_id = s.table_id AND t.end_snapshot IS NULL WHERE t.table_name = ${H.q(name)}`);
      const count = async (src, where) => Number((await H.rowsOf(lake.c, `SELECT count(*)::BIGINT AS n FROM ${src} WHERE ${where}`))[0].n);
      for (const k of kept) {
        const lit = v => (/timestamp/i.test(k.type) ? `${/tz|zone/i.test(k.type) ? "TIMESTAMPTZ" : "TIMESTAMP"} ${H.q(v)}`
          : /date/i.test(k.type) ? `DATE ${H.q(v)}` : v);
        for (const where of [`${H.qi(k.col)} = ${lit(k.lo)}`, `${H.qi(k.col)} = ${lit(k.hi)}`, `${H.qi(k.col)} < ${lit(k.lo)}`,
                             `${H.qi(k.col)} > ${lit(k.hi)}`, `${H.qi(k.col)} BETWEEN ${lit(k.lo)} AND ${lit(k.hi)}`, `${H.qi(k.col)} IS NULL`]) {
          assert.equal(await count(`lake.${H.qi(name)}`, where), await count(`delta_scan(${H.q(root)})`, where), `${name}: ${where}`);
        }
      }
      // And the bounds are for skipping only: the lowest and highest values asked for are the files' own.
      for (const col of new Set(kept.map(k => k.col))) {
        const ends = async src => JSON.stringify((await H.rowsOf(lake.c, `SELECT min(${H.qi(col)})::VARCHAR AS lo, max(${H.qi(col)})::VARCHAR AS hi, count(${H.qi(col)})::BIGINT AS n FROM ${src}`))[0]);
        assert.equal(await ends(`lake.${H.qi(name)}`), await ends(`delta_scan(${H.q(root)})`), `${name}: min, max and count of ${col}`);
      }
      if (name === "plain") assert.ok(kept.some(k => k.col === "id"), "plain's id has stats in the lake");
      if (name === "types") {
        for (const col of ["i8", "i16", "i32", "d", "ts", "ts_ntz"]) assert.ok(kept.some(k => k.col === col), `types' ${col} has stats in the lake`);
        for (const col of ["f32", "dec", "txt", "flag"]) assert.ok(!kept.some(k => k.col === col), `types' ${col} has none`);
      }
    } finally { lake.close(); }
  });
}

test("a filter opens only the files whose stats can hold its rows", { skip: skip || (!cases.plain?.made && "not written") }, async () => {
  const lake = await H.openLake();
  try {
    const root = fwd(join(FIXTURES, "plain"));
    const state = await readDelta(lake.c, root);
    await syncTable(lake.c, "plain", state, { dvDir: lake.dvDir });
    assert.equal(state.files.length, 5);
    await lake.c.run("CALL enable_logging(['FileSystem'], storage = 'memory');");
    const opened = async sql => {
      await lake.c.run("CALL truncate_duckdb_logs();");
      const rows = await H.rowsOf(lake.c, sql);
      const { paths } = await openedSince(lake.c, 0);
      return { rows, files: paths.filter(p => p.endsWith(".parquet")).length };
    };
    const one = await opened("SELECT count(*)::INTEGER AS n FROM lake.plain WHERE id = 2500");
    assert.deepEqual([one.rows[0].n, one.files], [1, 1], "one row, from the one file that can hold it");
    const two = await opened("SELECT count(*)::INTEGER AS n FROM lake.plain WHERE id BETWEEN 900 AND 1100");
    assert.deepEqual([two.rows[0].n, two.files], [201, 2]);
    const none = await opened("SELECT count(*)::INTEGER AS n FROM lake.plain WHERE id > 100000");
    assert.deepEqual([none.rows[0].n, none.files], [0, 0]);
  } finally { lake.close(); }
});

test("one lake, table after table: each read right after its sync, as the engine does", { skip }, async () => {
  const lake = await H.openLake();
  try {
    for (const [name, info] of Object.entries(cases)) {
      if (!info.made) continue;
      const root = fwd(join(FIXTURES, name));
      const state = await readDelta(lake.c, root);
      await syncTable(lake.c, name, state, { dvDir: lake.dvDir });
      const same = await H.sameRows(lake.c, `lake.${H.qi(name)}`, `delta_scan(${H.q(root)})`, state.fields.map(f => f.name));
      assert.deepEqual([same.onlyInFirst, same.onlyInSecond], [0, 0], `${name}: ${JSON.stringify(same)}`);
    }
  } finally { lake.close(); }
});

// A connection of its own for each read, as the engine gives readDelta: its commits are read at the same time.
const ownConn = lake => async fn => {
  const c = await lake.db.connect();
  try { return await fn(c); } finally { c.closeSync(); }
};
// What a read says of a table, its files in an order of their own: the same table read two ways reads the same.
const shape = s => ({
  version: s.version, fields: s.fields, partitionColumns: s.partitionColumns, columnMapping: s.columnMapping,
  files: s.files.map(({ key, path, size, records, partitionValues, deletes }) => JSON.stringify({ key, path, size, records, partitionValues, deletes })).sort(),
});

for (const [name, info] of Object.entries(cases)) {
  test(`${name}: read on from each version, the same as read whole`, { skip: skip || (!info.made && `not written: ${info.why}`) }, async () => {
    const lake = await H.openLake();
    try {
      const root = fwd(join(FIXTURES, name));
      const latest = (await readDelta(lake.c, root)).version;
      let before = null;
      for (let v = 0; v <= latest; v++) {
        const whole = await readDelta(lake.c, root, { version: v });
        const on = before ? await readDelta(lake.c, root, { version: v, from: before.version, base: before.log, withConn: ownConn(lake) }) : whole;
        assert.deepEqual(shape(on), shape(whole), `${name} at version ${v}`);
        before = on;
      }
    } finally { lake.close(); }
  });
}

test("a table followed commit by commit stays equal to delta_scan, time travel included, and so does one synced on", { skip }, async () => {
  const lake = await H.openLake();
  try {
    const root = fwd(join(FIXTURES, "churn"));
    let steps = [];
    const snapshots = [];
    let before = null, churnAt = null;
    for (let step = 0; step < 7; step++) {
      const out = JSON.parse(execFileSync("python", [MAKE, FIXTURES, "churn", String(step)], { encoding: "utf8" }));
      steps = out.steps;
      // A checkpoint between two syncs: the next one reads from it, not on from where it got to.
      if (step === 4) execFileSync("python", ["-c", `from deltalake import DeltaTable; DeltaTable(r'''${root}''').create_checkpoint()`]);
      const state = await readDelta(lake.c, root);
      await syncTable(lake.c, "churn", state, { dvDir: lake.dvDir });
      // Its snapshot (semantic.js's stats hold while it stays): the sync's own, newer than the last one's.
      const [newest] = await H.rowsOf(lake.c, "SELECT max(snapshot_id)::BIGINT AS id FROM lake.snapshots()");
      const at = (await snapshotsOf(lake.c, ["churn", "no_such_table"])).churn;
      assert.equal(at, Number(newest.id), `after ${steps[step]}: the sync's snapshot`);
      if (churnAt != null) assert.ok(at > churnAt, `after ${steps[step]}: a new snapshot`);
      churnAt = at;
      const names = state.fields.map(f => f.name);
      const same = await H.sameRows(lake.c, "lake.churn", `delta_scan(${H.q(root)})`, names);
      assert.deepEqual([same.onlyInFirst, same.onlyInSecond], [0, 0], `after ${steps[step]}: ${JSON.stringify(same)}`);
      // The same table synced on from its last sync: only the new commits are read, and the rows are the same.
      if (before) {
        const [old] = await H.rowsOf(lake.c, "SELECT count(*)::BIGINT AS n FROM lake.churn_on");
        assert.equal(Number(old.n), before.rows, `before its sync, ${steps[step]} isn't seen`);
      }
      const on = before ? await readDelta(lake.c, root, { from: before.state.version, base: before.state.log, withConn: ownConn(lake) }) : state;
      assert.equal(on.whole, !before || step === 4, `after ${steps[step]}: read whole only with no sync before it, or a newer checkpoint`);
      if (before && step !== 4) assert.equal(on.commitsRead, on.version - before.state.version);
      assert.deepEqual(shape(on), shape(state), `after ${steps[step]}`);
      await syncTable(lake.c, "churn_on", on, { dvDir: lake.dvDir });
      // Another table's sync moves only that table's snapshot, and tableMetaOf carries live row counts too.
      const both = await snapshotsOf(lake.c, ["churn", "churn_on", "no_such_table"]);
      assert.deepEqual(Object.keys(both).sort(), ["churn", "churn_on"]);
      assert.equal(both.churn, churnAt, `after ${steps[step]}: churn_on's sync leaves churn where it was`);
      assert.ok(both.churn_on > churnAt);
      const meta = await tableMetaOf(lake.c, ["churn", "no_such_table"]);
      const [liveCount] = await H.rowsOf(lake.c, "SELECT count(*)::BIGINT AS n FROM lake.churn");
      assert.deepEqual(meta, { churn: { snap: churnAt, rows: Number(liveCount.n) } });
      const sameOn = await H.sameRows(lake.c, "lake.churn_on", `delta_scan(${H.q(root)})`, names);
      assert.deepEqual([sameOn.onlyInFirst, sameOn.onlyInSecond], [0, 0], `synced on, after ${steps[step]}: ${JSON.stringify(sameOn)}`);
      before = { state: on, rows: sameOn.rows };
      const [s] = await H.rowsOf(lake.c, "SELECT max(snapshot_id)::BIGINT AS id FROM lake.snapshots()");
      snapshots.push({ version: out.version, snapshot: Number(s.id), rows: same.rows });
    }
    for (const s of snapshots) {
      const [r] = await H.rowsOf(lake.c, `SELECT count(*)::BIGINT AS n FROM lake.churn AT (VERSION => ${s.snapshot})`);
      assert.equal(Number(r.n), s.rows, `time travel to Delta version ${s.version}`);
    }
  } finally { lake.close(); }
});

test("column mapping: a rename after the files were registered keeps their values", { skip: skip || (!cases.column_mapping?.made && "not written") }, async () => {
  const lake = await H.openLake();
  try {
    const root = fwd(join(FIXTURES, "column_mapping"));
    await syncTable(lake.c, "cm", await readDelta(lake.c, root, { version: 1 }), { dvDir: lake.dvDir });
    const [before] = await H.rowsOf(lake.c, "SELECT count(region)::BIGINT AS n FROM lake.cm");
    assert.equal(Number(before.n), 1000);
    const state = await readDelta(lake.c, root);
    const { lake: at } = await syncTable(lake.c, "cm", state, { dvDir: lake.dvDir });
    const cols = (await H.rowsOf(lake.c, `DESCRIBE lake.${H.qi(at)}`)).map(r => r.column_name);
    assert.deepEqual(cols, ["id", "area", "amount"]);
    const same = await H.sameRows(lake.c, `lake.${H.qi(at)}`, `delta_scan(${H.q(root)})`, state.fields.map(f => f.name));
    assert.deepEqual([same.onlyInFirst, same.onlyInSecond], [0, 0], JSON.stringify(same));
  } finally { lake.close(); }
});

// --- Tables this reader once read wrong, with no error ---

const extra = name => { const out = execFileSync("python", [MAKE, FIXTURES, "extra", name], { encoding: "utf8" }); return { root: fwd(join(FIXTURES, `extra_${name.replace(/_again$/, "")}`)), out }; };
const withLake = async (fn, o) => { const lake = await H.openLake(o); try { await fn(lake); } finally { lake.close(); } };

test("a column dropped and added again is another column: followed commit by commit, the old values never come back", { skip }, () => withLake(async lake => {
  const root = fwd(join(FIXTURES, "cm_readded"));
  let before = null;
  for (let v = 0; v <= 3; v++) {
    const state = await readDelta(lake.c, root, { version: v, ...(before ? { from: before.version, base: before.log } : {}) });
    const { lake: at } = await syncTable(lake.c, "again", state, { dvDir: lake.dvDir });
    const [n] = await H.rowsOf(lake.c, `SELECT count(*)::INTEGER AS n${v === 1 ? "" : ", count(v)::INTEGER AS vs"} FROM lake.${H.qi(at)}`);
    assert.deepEqual(n, [{ n: 100, vs: 100 }, { n: 100 }, { n: 100, vs: 0 }, { n: 150, vs: 50 }][v], `at version ${v}`);
    before = state;
  }
}));

test("a lake table made again is found under its new name, and the old one goes after its grace, its files with it", { skip }, () => withLake(async lake => {
  const { root } = extra("retyped");
  const first = await syncTable(lake.c, "x", await readDelta(lake.c, root), { dvDir: lake.dvDir });
  assert.equal(first.lake, "x");
  extra("retyped_again");
  const next = await syncTable(lake.c, "x", await readDelta(lake.c, root), { dvDir: lake.dvDir });
  assert.notEqual(next.lake, "x", "INTEGER can't become VARCHAR in place");
  assert.deepEqual((await H.rowsOf(lake.c, `SELECT x FROM lake.${H.qi(next.lake)} ORDER BY x`)).map(r => r.x), ["007", "abc"]);
  assert.deepEqual((await H.rowsOf(lake.c, "SELECT x FROM lake.x ORDER BY x")).map(r => r.x), [7, 8], "a statement already on its way still finds the old one");
  assert.equal(await dropReplaced(lake.c, 60_000), 0, "not before its grace");
  assert.equal(await dropReplaced(lake.c, -1), 1);
  await assert.rejects(H.rowsOf(lake.c, "SELECT x FROM lake.x"), /does not exist/);
  const live = await H.rowsOf(lake.c, `SELECT DISTINCT table_id::INTEGER AS t FROM ${META}.ducklake_data_file WHERE end_snapshot IS NULL`);
  assert.deepEqual(live, [{ t: Number(next.tableId) }]);
  // Synced on, the new name stays.
  assert.equal((await syncTable(lake.c, "x", await readDelta(lake.c, root), { dvDir: lake.dvDir })).lake, next.lake);
}));

test("a widened column reads its old files and its new ones", { skip }, () => withLake(async lake => {
  const { root } = extra("widened");
  await syncTable(lake.c, "w", await readDelta(lake.c, root), { dvDir: lake.dvDir });
  extra("widened_again");
  const { lake: at } = await syncTable(lake.c, "w", await readDelta(lake.c, root), { dvDir: lake.dvDir });
  assert.deepEqual((await H.rowsOf(lake.c, `SELECT x::VARCHAR AS v, typeof(x) AS t FROM lake.${H.qi(at)} ORDER BY x`)).map(r => [r.v, r.t]),
    [["1", "BIGINT"], ["2", "BIGINT"], ["3000000000", "BIGINT"]]);
}));

test("what the log means isn't known, so nothing is read: a feature not known here, a commit gone, a partition's value in the log only", { skip }, () => withLake(async lake => {
  await assert.rejects(readDelta(lake.c, extra("unknown_feature").root), e => e.unreadable && /uses madeUpFeature, which isn't read here/.test(e.message));
  await assert.rejects(readDelta(lake.c, extra("gap").root), /has no commit 2,/);
  await assert.rejects(readDelta(lake.c, extra("loose_partition").root), e => e.unreadable && /partitioned by region/.test(e.message));
}));

test("two tables whose files have one name each read their own copies", { skip }, () => withLake(async lake => {
  extra("same_names");
  const a = await servedTable(lake, "extra_same_names/a"), b = await servedTable(lake, "extra_same_names/b");
  await a.sync();
  await a.service.noteOpened(await a.urls());
  await a.service.idle();
  assert.equal((await a.service.held()).locals.length, 1);
  await b.sync();
  await b.service.noteOpened(await b.urls());
  await b.service.idle();
  await a.sync(); await b.sync();
  const ends = async n => Object.values((await H.rowsOf(lake.c, `SELECT min(x)::INTEGER AS lo, max(x)::INTEGER AS hi FROM lake.${H.qi(n)}`))[0]);
  assert.deepEqual(await ends("extra_same_names/a"), [0, 99]);
  assert.deepEqual(await ends("extra_same_names/b"), [1000, 1099]);
}));

test("Iceberg: a column renamed, a name given again and a widened type read as Iceberg means them, first synced or followed", { skip }, () => withLake(async lake => {
  const made = JSON.parse(extra("iceberg").out);
  for (const [name, { before, after }] of Object.entries(made)) {
    const want = await H.rowsOf(lake.c, `SELECT * FROM iceberg_scan(${H.q(after)}) ORDER BY id`);
    for (const steps of [[after], [before, after]]) {
      let at = null;
      for (const s of steps) ({ lake: at } = await syncTable(lake.c, `${name}_${steps.length}`, await readIceberg(lake.c, s), { dvDir: lake.dvDir }));
      assert.deepEqual(await H.rowsOf(lake.c, `SELECT * FROM lake.${H.qi(at)} ORDER BY id`), want, `${name}, after ${steps.length} sync(s)`);
    }
  }
  const values = async (n, col) => (await H.rowsOf(lake.c, `SELECT ${col} AS v FROM iceberg_scan(${H.q(made[n].after)}) ORDER BY id`)).map(r => r.v);
  assert.deepEqual(await values("renamed", "w"), ["a", "b", "c"]);
  assert.deepEqual(await values("readded", "v"), [null, null, "c"]);
}, { extensions: ["avro", "iceberg", "delta", "ducklake"] }));

test("what is refused stays refused in the lake's own file, with where and why, and an older reader's word isn't kept", { skip }, () => withLake(async lake => {
  await refuseTable(lake.c, "t", "loc/1", "it's wrong");
  assert.deepEqual(await syncedBrief(lake.c, "t"), { synced: null, refused: { location: "loc/1", why: "it's wrong" } });
  await lake.c.run(`UPDATE ${META}.studio_refused SET reader = 1`);
  assert.deepEqual(await syncedBrief(lake.c, "t"), { synced: null, refused: null });
}));

// A connection that answers readIceberg's questions from memory: no library here writes an equality delete.
test("an Iceberg table with equality deletes is refused, not read with its deleted rows", async () => {
  const answers = [[/^DESCRIBE/, [{ column_name: "id", column_type: "INTEGER" }]], [/read_text/, [{ content: JSON.stringify({ location: "/t", snapshots: [] }) }]],
    [/iceberg_metadata/, [{ content: "DATA", file_path: "/t/a.parquet", record_count: 2 }, { content: "EQUALITY_DELETES", file_path: "/t/d.parquet", record_count: 1 }]],
    [/read_blob/, []]];
  const c = { runAndReadAll: async sql => ({ getRowObjectsJson: () => answers.find(([re]) => re.test(sql))[1] }) };
  await assert.rejects(readIceberg(c, "/t/metadata/1.metadata.json"), e => e.unreadable === true && /equality deletes, which aren't read here/.test(e.message));
});

// The service on a table the lake names by an abfss:// folder, whose files "download" from the local fixture.
// `wrap` stands between the service and the download, for one that is slow or fails.
async function servedTable(lake, name, { maxBytes = 1e12, wrap = d => d } = {}) {
  const local = fwd(join(FIXTURES, name));
  const remote = `abfss://ws@onelake.dfs.fabric.microsoft.com/item.Lakehouse/Tables/${name}`;
  const read = async () => ({ ...(await readDelta(lake.c, local)), root: remote });
  const filesDir = fwd(join(lake.dir, "files"));
  let queue = Promise.resolve();
  const withConn = fn => (queue = queue.then(() => fn(lake.c), () => fn(lake.c)));
  const service = createTableService({
    withConn, filesDir, maxBytes, graceMs: 0,
    download: wrap(async (url, dst) => {
      const src = join(local, decodeURIComponent(url.slice(remote.length + 1)));
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      return statSync(dst).size;
    }),
  });
  const sync = async () => syncTable(lake.c, name, await read(), { dvDir: lake.dvDir, held: await service.held() });
  const urls = async () => (await H.rowsOf(lake.c, `SELECT t.path || f.path AS url FROM ${META}.ducklake_data_file f
    JOIN ${META}.ducklake_table t USING (table_id) WHERE t.table_name = ${H.q(name)} AND f.end_snapshot IS NULL AND f.path_is_relative`)).map(r => r.url);
  return { local, remote, service, sync, urls, filesDir };
}

// Every file under `dir`, with its size: what the cache folder holds on disk, a download's .part included.
const onDisk = dir => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }) : []).filter(e => e.isFile())
  .map(e => ({ name: e.name, bytes: statSync(join(e.parentPath ?? e.path, e.name)).size }));

test("the service brings a read file here, and only that file", { skip }, async () => {
  const lake = await H.openLake();
  try {
    const t = await servedTable(lake, "part_multi");
    await t.sync();
    const all = await t.urls();
    await t.service.noteOpened([all[0]]);
    await t.service.idle();
    const s = await t.service.stats();
    assert.equal(s.swapped, 1);
    assert.equal((await t.urls()).length, all.length - 1, "one file is read from here now, the rest from OneLake");
    // Every file here: the table reads entirely from local copies, partition folders and all.
    await t.service.noteOpened(all);
    await t.service.idle();
    assert.equal((await t.urls()).length, 0);
    const names = (await readDelta(lake.c, t.local)).fields.map(f => f.name);
    const same = await H.sameRows(lake.c, "lake.part_multi", `delta_scan(${H.q(t.local)})`, names);
    assert.deepEqual([same.onlyInFirst, same.onlyInSecond], [0, 0], JSON.stringify(same));
  } finally { lake.close(); }
});

test("a table asked for whole comes here whole, no statement needed", { skip }, async () => {
  const lake = await H.openLake();
  try {
    const t = await servedTable(lake, "part_multi");
    await t.sync();
    const all = await t.urls();
    assert.ok(all.length > 1, "a table of several files");
    const got = await t.service.fetchTable("part_multi");
    assert.equal(got.files, all.length);
    assert.equal(got.left, 0);
    assert.equal((await t.urls()).length, 0, "every file is read from here now");
    // Asked again, there is nothing left to bring.
    assert.deepEqual(await t.service.fetchTable("part_multi"), { files: 0, bytes: 0, left: 0 });
    const names = (await readDelta(lake.c, t.local)).fields.map(f => f.name);
    const same = await H.sameRows(lake.c, "lake.part_multi", `delta_scan(${H.q(t.local)})`, names);
    assert.deepEqual([same.onlyInFirst, same.onlyInSecond], [0, 0], JSON.stringify(same));
  } finally { lake.close(); }
});

test("a copy a commit no longer names is deleted; one still named stays", { skip }, async () => {
  const lake = await H.openLake();
  try {
    // A table of its own to change: churn's first two steps, copied.
    const name = "served_churn";
    const local = fwd(join(FIXTURES, name));
    cpSync(fwd(join(FIXTURES, "plain")), local, { recursive: true });
    const t = await servedTable(lake, name);
    await t.sync();
    await t.service.noteOpened(await t.urls());
    await t.service.idle();
    const held = await t.service.held();
    assert.equal(held.locals.length, 5);
    // OPTIMIZE: every file replaced by one.
    execFileSync("python", ["-c", `from deltalake import DeltaTable; DeltaTable(r'''${local}''').optimize.compact()`]);
    await t.sync();
    await t.service.tidy();   // marks the five copies
    await t.service.tidy();   // and, past a grace of 0, deletes them
    const s = await t.service.stats();
    assert.equal(s.deleted, 5, JSON.stringify(s));
    for (const copy of held.locals) assert.ok(!existsSync(copy), `${copy} should be gone`);
    // The new file is read from OneLake until a statement opens it; then it comes and stays.
    await t.service.noteOpened(await t.urls());
    await t.service.idle();
    await t.service.tidy();
    assert.equal((await t.service.stats()).held, 1);
  } finally { lake.close(); }
});

test("past its budget, the least recently read copy goes back to OneLake", { skip }, async () => {
  const lake = await H.openLake();
  try {
    const t0 = await servedTable(lake, "plain");
    await t0.sync();
    const all = await t0.urls();
    const sizes = (await H.rowsOf(lake.c, `SELECT file_size_bytes AS b FROM ${META}.ducklake_data_file WHERE end_snapshot IS NULL`)).map(r => Number(r.b));
    // Room for two files.
    const t = await servedTable(lake, "plain", { maxBytes: Math.max(...sizes) * 2 + 1 });
    for (const u of all) { await t.service.noteOpened([u]); await t.service.idle(); }
    const s = await t.service.stats();
    assert.equal(s.held, 2, JSON.stringify(s));
    assert.equal(s.evicted, all.length - 2);
    // The two held are the last two read.
    const remote = new Set(await t.urls());
    assert.ok(!remote.has(all.at(-1)) && !remote.has(all.at(-2)), "the most recently read stay here");
  } finally { lake.close(); }
});

test("files opened together stay under the budget while they come down, not only once they are held", { skip }, async () => {
  const lake = await H.openLake();
  try {
    const t0 = await servedTable(lake, "plain");
    await t0.sync();
    const all = await t0.urls();
    assert.ok(all.length >= 4, "enough files to come down side by side");
    const bytesOf = new Map((await H.rowsOf(lake.c, `SELECT t.path || f.path AS url, f.file_size_bytes AS b FROM ${META}.ducklake_data_file f
      JOIN ${META}.ducklake_table t USING (table_id) WHERE f.end_snapshot IS NULL`)).map(r => [r.url, Number(r.b)]));
    const maxBytes = Math.max(...bytesOf.values()) * 2 + 1;   // room for two
    let flying = 0, most = 0;
    // Each download takes a while, so every one the service starts is under way at the same time.
    const wrap = d => async (url, dst) => {
      assert.ok(bytesOf.has(url), `${url} is a file of the table`);
      flying += bytesOf.get(url);
      most = Math.max(most, flying);
      await new Promise(r => setTimeout(r, 60));
      try { return await d(url, dst); } finally { flying -= bytesOf.get(url); }
    };
    const t = await servedTable(lake, "plain", { maxBytes, wrap });
    await t.service.noteOpened(all);
    await t.service.idle();
    assert.ok(most > 0 && most <= maxBytes, `${most} bytes were coming down at once, with a limit of ${maxBytes} for everything kept`);
    const s = await t.service.stats();
    assert.equal(s.downloaded, all.length, "and every file still came, in turn");
    assert.ok(s.heldBytes <= maxBytes, JSON.stringify(s));
  } finally { lake.close(); }
});

test("a download that fails leaves no .part, and one left by a process that died is deleted at the next start", { skip }, async () => {
  const lake = await H.openLake();
  try {
    const t0 = await servedTable(lake, "plain");
    await t0.sync();
    const all = await t0.urls();
    // Half a file arrives, and then the connection is gone.
    const wrap = () => async (_url, dst) => {
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, "PAR1 half a file");
      throw new Error("socket hang up");
    };
    const failing = await servedTable(lake, "plain", { wrap });
    // What a process killed mid-download left, from before this one started.
    const stale = join(failing.filesDir, "ws", "item.Lakehouse", "Tables", "plain", "left-behind.parquet.part");
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, "PAR1 from a process that died");
    await failing.service.noteOpened(all);
    await failing.service.idle();
    const s = await failing.service.stats();
    assert.equal(s.failed, all.length, JSON.stringify(s));
    assert.equal(s.held, 0);
    assert.deepEqual(onDisk(failing.filesDir), [], "nothing in the cache folder: not this run's halves, not the old one");
    assert.equal((await failing.urls()).length, all.length, "and the table still reads every file from OneLake");
  } finally { lake.close(); }
});
