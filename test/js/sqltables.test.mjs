// sqltables.js: a table's SQL name found in OneLake, and a model's GUIDs named, on the real
// cache-first layer with a fake catalog and Fabric. What is under test is when each is asked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createStore } = require("../../core/onelake/store.js");
const { createOneLake } = require("../../core/onelake/onelake.js");
const { createSqlTables } = require("../../core/sqltables.js");

const LOC = "abfss://ws@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Tables/dbo/t/metadata/1.metadata.json";
const metadata = {
  "format-version": 2, "current-snapshot-id": 1, "current-schema-id": 0,
  schemas: [{ "schema-id": 0, fields: [{ id: 1, name: "id", type: "long", required: false }] }],
  snapshots: [{ "snapshot-id": 1, "timestamp-ms": 1, summary: { "total-records": "5" } }],
};

function world({ ttlMs = 60_000 } = {}) {
  const w = {
    now: 1000,
    items: ["old.Lakehouse"],
    tables: [{ schema: "dbo", table: "t" }],
    itemName: "old.Lakehouse",
    calls: [],
  };
  w.catalog = {
    reset: () => {},
    listWorkspaces: async () => { w.calls.push("workspaces"); return ["ws"]; },
    listItems: async () => { w.calls.push("items"); return w.items.map(name => ({ name, kind: "Lakehouse" })); },
    listTables: async () => { w.calls.push("tables"); return w.tables; },
    loadTable: async () => { w.calls.push("load"); return { metadata, metadataLocation: LOC }; },
    // OneLake's own listings name an item by its GUIDs (no Fabric API); `fresh` reads them past its memo.
    itemOf: async (_ws, _id, { fresh = false } = {}) => { w.calls.push("names"); if (fresh) w.fresh++; return { workspace: "ws", item: w.itemName }; },
  };
  w.fresh = 0;
  w.fabric = { reset() {} };
  w.onelake = createOneLake({ catalog: w.catalog, fabric: w.fabric, prefetchEnabled: () => false,
                              store: createStore({ dir: null, ttlMs, now: () => w.now }) });
  w.sql = createSqlTables({ onelake: w.onelake, paths: async () => ({ emptyTableSql: () => "SELECT 1" }) });
  return w;
}
const ref = (item = "old") => ({ kind: "lakehouse", workspace: "ws", item, schema: "dbo", table: "t" });
const count = (w, what) => w.calls.filter(c => c === what).length;
const GUIDS = [{ workspace: "w-guid", item: "i-guid", schema: "dbo", table: "t" }];

test("a table resolves from the cache, with nothing asked twice", async () => {
  const w = world();
  assert.equal((await w.sql.resolve(ref())).metadataLocation, LOC);
  w.calls.length = 0;
  assert.equal((await w.sql.resolve(ref())).metadataLocation, LOC);
  assert.deepEqual(w.calls, []);
});

test("an item made since the listing resolves: a miss reads the listing again, once", async () => {
  const w = world();
  await w.sql.resolve(ref());
  w.items = ["old.Lakehouse", "made.Lakehouse"];
  w.calls.length = 0;
  assert.equal((await w.sql.resolve(ref("made"))).item, "made");
  assert.equal(count(w, "items"), 1);
});

test("a name typed by hand that exists nowhere is one listing read and the plain error", async () => {
  const w = world();
  await w.sql.resolve(ref());
  w.calls.length = 0;
  await assert.rejects(w.sql.resolve(ref("typo")), /there is no lakehouse typo in workspace ws/);
  assert.equal(count(w, "items"), 1);
  assert.equal(count(w, "names"), 0, "no GUIDs behind it, so nothing to look up");
});

test("an item's name, however old, is looked up once, ever", async () => {
  const w = world({ ttlMs: 0 });
  assert.deepEqual(await w.sql.nameTables(GUIDS), ["ws.old.dbo.t"]);
  w.now += 365 * 24 * 3600 * 1000;
  assert.deepEqual(await w.sql.nameTables(GUIDS), ["ws.old.dbo.t"]);
  await new Promise(r => setImmediate(r));   // a refresh behind the caller would have started by now
  assert.equal(count(w, "names"), 1);
  assert.equal(w.fresh, 0);
});

test("a bare name is a table only in a workspace OneLake has; elsewhere it is DuckDB's, asked about once a minute", async () => {
  const w = world();
  const bare = (workspace, item = "old") => ({ ...ref(item), workspace, bare: true });
  assert.equal((await w.sql.resolve(bare("ws"))).metadataLocation, LOC);
  w.calls.length = 0;
  assert.equal(await w.sql.resolve(bare("s")), null, "s.a.b.c, a struct's field, is no OneLake table");
  assert.equal(count(w, "workspaces"), 1, "the listing is read again once, for a workspace made since");
  assert.equal(await w.sql.resolve(bare("s")), null);
  assert.equal(count(w, "workspaces"), 1);
});

test("a write's scopes carry the workspace's GUID, read off where a table's data is written, with nothing asked of Fabric", async () => {
  const w = world();
  const guid = "67d3feed-4012-4319-b231-c184031d3617";
  // As OneLake's catalog answers since 2026-11-15: the table and its metadata file by name, write.data.path by GUID.
  w.catalog.loadTable = async () => ({ metadata: { ...metadata, location: "abfss://ws@onelake.dfs.fabric.microsoft.com/old.Lakehouse/Tables/dbo/t",
      properties: { "write.data.path": `abfs://${guid}@onelake.dfs.fabric.microsoft.com/4be44169-0fe1-48cb-8b10-cd333a14a84e/Tables/dbo/t` } },
    metadataLocation: "abfss://ws@onelake.dfs.fabric.microsoft.com/old.Lakehouse/Tables/dbo/t/metadata/v3.metadata.json" });
  w.fabric.workspaceId = async () => { w.calls.push("fabric"); return "from-fabric"; };
  const lh = await w.sql.lakehouseOf({ workspace: "ws", item: "old" });
  assert.ok(lh.scopes.includes(`abfss://${guid}@onelake.dfs.fabric.microsoft.com/`), lh.scopes.join(" "));
  assert.equal(count(w, "fabric"), 0);
});

test("ws.old_lakehouse is lakehouse old, or the lakehouse named old_lakehouse; with both, it is refused", async () => {
  const w = world();
  const lh = await w.sql.resolve({ ...ref("old_lakehouse"), bare: true });
  assert.deepEqual([lh.item, lh.metadataLocation], ["old", LOC]);
  assert.deepEqual(await w.sql.resolveFile({ workspace: "ws", item: "OLD_LAKEHOUSE", written: "ws.OLD_LAKEHOUSE/Files" }),
    { workspace: "ws", item: "old.Lakehouse" });
  assert.equal((await w.sql.lakehouseOf({ workspace: "ws", item: "old_lakehouse" })).item, "old.Lakehouse");
  w.items = ["old_lakehouse.Lakehouse"];
  assert.equal((await w.sql.resolve({ ...ref("old_lakehouse"), bare: true }, { fresh: true })).item, "old_lakehouse");
  w.items = ["old.Lakehouse", "old_lakehouse.Lakehouse"];
  await assert.rejects(w.sql.resolve({ ...ref("old_lakehouse"), bare: true }, { fresh: true }),
    /has both a lakehouse old and a lakehouse old_lakehouse, so the name means two lakehouses\. Write ws\.old for the first/);
});

test("an item that isn't there says what the name may have meant", async () => {
  const w = world();
  w.catalog.listItems = async () => [{ name: "old.Lakehouse", kind: "Lakehouse" }, { name: "gold.Warehouse", kind: "Warehouse" }];
  await assert.rejects(w.sql.resolve({ ...ref("gold"), bare: true }), /there is no lakehouse gold in workspace ws — gold is a warehouse: ws\.gold_warehouse\.dbo\.t/i);
});

test("ws.x_warehouse is warehouse x, or the lakehouse named x_warehouse when that is all the workspace has", async () => {
  const w = world();
  w.items = ["x_warehouse.Lakehouse"];
  const r = await w.sql.resolve({ kind: "warehouse", workspace: "ws", item: "x", schema: "dbo", table: "t", asLakehouse: "x_warehouse" });
  assert.deepEqual([r.kind, r.item], ["lakehouse", "x_warehouse"]);
});

test("a table named by its GUIDs resolves as the item they stand for, looked up once", async () => {
  const w = world();
  const byGuid = { byGuid: true, kind: null, workspace: "w-guid", item: "i-guid", schema: "dbo", table: "t" };
  const r = await w.sql.resolve(byGuid);
  assert.deepEqual([r.kind, r.workspace, r.item, r.metadataLocation], ["lakehouse", "ws", "old", LOC]);
  await w.sql.resolve(byGuid);
  assert.equal(count(w, "names"), 1);
  assert.deepEqual(await w.sql.place(byGuid), { workspace: "ws", item: "old.Lakehouse", schema: "dbo", table: "t" });
});

test("a renamed item: the compiled name goes on resolving, and the new name is kept", async () => {
  const w = world();
  await w.sql.nameTables(GUIDS);
  w.items = ["new.Lakehouse"];
  w.itemName = "new.Lakehouse";
  w.calls.length = 0;

  // As the compiled SQL wrote it, so the view is made under the name the SQL reads.
  const r = await w.sql.resolve(ref("old"));
  assert.equal(r.item, "old");
  assert.equal(r.metadataLocation, LOC);
  assert.equal(count(w, "names"), 1);
  assert.equal(w.fresh, 1, "past the catalog's memo of the workspaces' names too");

  // The next time the panel names the model, with no lookup.
  w.calls.length = 0;
  assert.deepEqual(await w.sql.nameTables(GUIDS), ["ws.new.dbo.t"]);
  assert.equal(count(w, "names"), 0);
  // And the new name resolves in its own right.
  assert.equal((await w.sql.resolve(ref("new"))).item, "new");
});

test("an item gone for good, with its name unchanged, gives the plain error", async () => {
  const w = world();
  await w.sql.nameTables(GUIDS);
  w.items = [];
  await assert.rejects(w.sql.resolve(ref("old")), /there is no lakehouse old in workspace ws/);
});

test("offline, a rename's check gives the real error", async () => {
  const w = world();
  await w.sql.nameTables(GUIDS);
  w.items = [];
  w.catalog.itemOf = async () => { throw new Error("connection reset"); };
  await assert.rejects(w.sql.resolve(ref("old")), /there is no lakehouse old/);
});

test("past the cache, a table no longer listed is gone: not waited on as a conversion", async () => {
  const w = world();
  await w.sql.resolve(ref());
  w.tables = [];
  w.calls.length = 0;
  await assert.rejects(w.sql.resolve(ref(), { fresh: true }), /there is no table t in old.Lakehouse/);
  assert.equal(count(w, "load"), 0);
});

test("a table with no folder says so plainly, with the closest listed names", async () => {
  const w = world();
  w.tables = [{ schema: "dbo", table: "dim_duid" }, { schema: "mart", table: "dim_duids" }, { schema: "dbo", table: "fact_sales" }];
  w.catalog.loadTable = async (lh, t) => {
    throw Object.assign(new Error(`no table ${t.schema}.${t.table} in ws/old`), { status: 404, noTable: true });
  };
  const named = table => ({ ...ref(), table });
  await assert.rejects(w.sql.resolve(named("dim_duidd")),
    e => e.message === "no table dbo.dim_duidd in ws/old — closest: dbo.dim_duid, mart.dim_duids");
  await assert.rejects(w.sql.resolve(named("no_such_table_xyz")), e => e.message === "no table dbo.no_such_table_xyz in ws/old");
});

test("a folder that is no table says so as it is, with nothing added", async () => {
  const w = world();
  const why = "dbo.t is not a valid OneLake table: its folder has neither a Delta log nor Iceberg metadata";
  w.catalog.loadTable = async () => { throw Object.assign(new Error(why), { status: 404, notValid: true }); };
  await assert.rejects(w.sql.resolve(ref()), e => e.message === why && e.notValid === true);
});

test("offline, a kept listing cannot say an item does not exist", async () => {
  const w = world();
  await w.sql.resolve(ref());
  const offline = createSqlTables({ onelake: w.onelake, paths: async () => ({}), offlineReason: () => "no internet" });
  await assert.rejects(offline.resolve(ref("elsewhere")), e => e.offline === true &&
    /lakehouse elsewhere is not cached on this machine, and there is no internet/.test(e.message));
});

test("a file's lakehouse is found as a table's is: any case, and a miss says the file's name", async () => {
  const w = world();
  const file = (workspace, item) => ({ workspace, item, written: `${workspace}.${item}/Files` });
  assert.deepEqual(await w.sql.resolveFile(file("WS", "OLD")), { workspace: "ws", item: "old.Lakehouse" });
  w.calls.length = 0;
  assert.deepEqual(await w.sql.resolveFile(file("ws", "old")), { workspace: "ws", item: "old.Lakehouse" });
  assert.deepEqual(w.calls, [], "from the cache");
  await assert.rejects(w.sql.resolveFile(file("ws", "nosuch")), /ws\.nosuch\/Files: there is no lakehouse nosuch in workspace ws/);
});

test("past the cache, every read goes to OneLake", async () => {
  const w = world();
  await w.sql.resolve(ref());
  w.calls.length = 0;
  await w.sql.resolve(ref(), { fresh: true });
  for (const what of ["workspaces", "items", "tables", "load"]) assert.equal(count(w, what), 1, `${what}: ${w.calls}`);
});

test("a Delta table is read from its own folder, and an Iceberg one from its metadata", async c => {
  const { createSqlTables } = require("../../core/sqltables.js");
  let format = "delta", location = "abfss://ANZ Retail Demo@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Tables/dbo/t/metadata/v3.metadata.json";
  const onelake = {
    workspaces: async () => ["ws"],
    items: async () => [{ name: "lh.Lakehouse", kind: "Lakehouse" }],
    tables: async () => [{ schema: "dbo", table: "t" }],
    table: async () => ({ empty: false, format, metadataLocation: location, at: 1 }),
  };
  const sql = createSqlTables({ onelake, paths: async () => ({}) });
  const ref = { kind: "lakehouse", workspace: "ws", item: "lh", schema: "dbo", table: "t" };
  assert.equal((await sql.resolve(ref)).deltaTable, "abfss://ANZ Retail Demo@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Tables/dbo/t");
  format = null;
  assert.ok((await sql.resolve(ref)).deltaTable, "not known to be Iceberg is not read as Iceberg");
  location = "https://onelake.dfs.fabric.microsoft.com/ws/lh.Lakehouse/Tables/dbo/t/metadata/v3.metadata.json";
  assert.equal((await sql.resolve(ref)).deltaTable, "abfss://ws@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Tables/dbo/t");
  format = "iceberg";
  const r = await sql.resolve(ref);
  assert.equal(r.deltaTable, null);
  assert.equal(r.metadataLocation, location);
});

test("a Delta table answers its folder, and its log is left to the engine, which reads it into the lake", async () => {
  const { createSqlTables } = require("../../core/sqltables.js");
  const onelake = {
    workspaces: async () => ["ws"],
    items: async () => [{ name: "lh.Lakehouse", kind: "Lakehouse" }],
    tables: async () => [{ schema: "dbo", table: "t" }],
    table: async () => ({ empty: false, format: "delta", at: 1,
      metadataLocation: "abfss://ws@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Tables/dbo/t/metadata/v3.metadata.json" }),
  };
  const sql = createSqlTables({ onelake, paths: async () => ({}) });
  const r = await sql.resolve({ kind: "lakehouse", workspace: "ws", item: "lh", schema: "dbo", table: "t" });
  assert.equal(r.deltaTable, "abfss://ws@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Tables/dbo/t");
  assert.equal(r.at, 1);
  assert.equal("deltaLocal" in r, false);
});

// A table with OneLake security: OneLake refuses its metadata to this user, and its rows come from
// the table read API (tableread.js), here a fake that says what it was asked.
function securedWorld({ refuse = "load", kept = null, now = 5000 } = {}) {
  const w = world();
  const forbidden = () => Object.assign(new Error("Reading dbo.t from the Iceberg catalog failed (HTTP 403)"), { status: 403 });
  // Written as Delta, so its log is read too.
  const delta = { ...metadata, properties: { XTABLE_METADATA: JSON.stringify({ sourceTableFormat: "DELTA", sourceIdentifier: "3" }) } };
  w.catalog.loadTable = async () => { w.calls.push("load"); if (refuse === "load") throw forbidden(); return { metadata: delta, metadataLocation: LOC }; };
  w.reads = [];
  w.kept = kept;
  const tableRead = {
    held: async () => w.kept,
    current: at => now - at <= 1000,
    ensure: async (t, o) => {
      w.reads.push([t, o]);
      if (w.readFails) throw w.readFails;
      w.kept = { files: ["C:/cache/secured/x/1/s0.arrows"], at: now };
      return w.kept;
    },
  };
  w.sql = createSqlTables({ onelake: w.onelake, paths: async () => ({ emptyTableSql: () => "SELECT 1" }), tableRead });
  return w;
}

test("a table whose metadata is refused is read through the table read API, by its folder's names", async () => {
  const w = securedWorld();
  const r = await w.sql.resolve(ref());
  assert.deepEqual(r.arrowFiles, ["C:/cache/secured/x/1/s0.arrows"]);
  assert.equal(r.secured, true);
  assert.equal(r.listed, undefined, "not kept current as a table in use: that would only be refused");
  assert.deepEqual(w.reads[0][0], { workspace: "ws", item: "old.Lakehouse", schema: "dbo", table: "t" });
});

test("a Delta table whose metadata reads is not secured here: a refusal of its log is the engine's to meet", async () => {
  const w = securedWorld({ refuse: "log" });
  const r = await w.sql.resolve(ref());
  assert.equal(r.secured, undefined);
  assert.ok(r.deltaTable, "the engine reads its log, and moves it to the table read API if OneLake refuses that");
});

test("a copy within its age asks OneLake nothing; an older one tries the direct read first", async () => {
  const w = securedWorld({ refuse: "none", kept: { files: ["C:/cache/secured/x/1/s0.arrows"], at: 4500 } });
  assert.equal((await w.sql.resolve(ref())).secured, true);
  assert.equal(count(w, "load"), 0);
  w.kept = { files: ["C:/cache/secured/x/1/s0.arrows"], at: 1000 };
  const r = await w.sql.resolve(ref());
  assert.equal(r.secured, undefined, "given the whole table since: no more charge");
  assert.equal(count(w, "load"), 1);
});

test("the engine's own refusal goes straight to the table read API", async () => {
  const w = securedWorld({ refuse: "none" });
  assert.equal((await w.sql.resolve(ref(), { secured: true })).secured, true);
  assert.equal(count(w, "load"), 0);
});

test("when the table read API refuses too, both refusals are said", async () => {
  const w = securedWorld();
  w.readFails = Object.assign(new Error("OneLake's table read API says you may not read dbo.t, or it does not exist (HTTP 403)"), { status: 403 });
  await assert.rejects(w.sql.resolve(ref()), e => e.status === 403
    && /Iceberg catalog failed \(HTTP 403\)/.test(e.message) && /that failed too: OneLake's table read API says you may not read/.test(e.message));
});

test("any other failure of the metadata is said as it was, and the API isn't asked", async () => {
  const w = securedWorld({ refuse: "none" });
  w.catalog.loadTable = async () => { throw Object.assign(new Error("Reading dbo.t failed (HTTP 401)"), { status: 401 }); };
  await assert.rejects(w.sql.resolve(ref()), e => e.status === 401);
  assert.equal(w.reads.length, 0);
});

test("a table the lake holds resolves from what the catalog keeps: nothing asked, nothing refreshed behind it, past its age too", async () => {
  const w = world();
  await w.sql.resolve(ref());
  w.calls.length = 0;
  w.now += 365 * 24 * 3600 * 1000;
  const asked = [];
  const held = async x => { asked.push(x); return { name: "t_lake", location: "abfss://ws@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Tables/dbo/t/metadata/0.metadata.json", at: 5 }; };
  const r = await w.sql.resolve(ref(), { held });
  assert.equal(r.lake, "t_lake");
  assert.equal(r.at, 5, "as old as the lake's sync");
  assert.match(r.metadataLocation, /0\.metadata\.json$/, "the snapshot the lake has");
  assert.deepEqual(r.listed, { workspace: "ws", item: "old.Lakehouse", schema: "dbo", table: "t" });
  assert.deepEqual(asked, [{ deltaTable: null, metadataLocation: LOC }]);
  await new Promise(res => setImmediate(res));
  assert.deepEqual(w.calls, [], "no request, and none behind it");

  // One the lake doesn't hold resolves as it always has.
  const fresh = await w.sql.resolve(ref(), { held: async () => ({ name: null }) });
  assert.equal(fresh.lake, undefined);
  assert.equal(fresh.metadataLocation, LOC);
  // Asked past the cache, the lake isn't asked: the table is read again, and the engine syncs it.
  asked.length = 0;
  await w.sql.resolve(ref(), { held, fresh: true });
  assert.deepEqual(asked, []);
});

test("a name that means two lakehouses is refused for a table the lake holds too", async () => {
  const w = world();
  w.items = ["old.Lakehouse", "old_lakehouse.Lakehouse"];
  await w.sql.resolve(ref());
  await assert.rejects(w.sql.resolve(ref("old_lakehouse"), { held: async () => ({ name: "t_lake", location: LOC, at: 1 }) }), /means two lakehouses/);
});

test("a Refresh over a lakehouse the lake holds a table of reads its metadata again, and says to sync it", async () => {
  const w = world();
  await w.sql.resolve(ref());
  w.calls.length = 0;
  w.onelake.refreshTables({ workspace: "ws", item: "old.Lakehouse" });
  const r = await w.sql.resolve(ref(), { held: async () => ({ name: "t_lake", location: LOC, at: 1 }) });
  assert.equal(r.sync, true);
  assert.equal(r.lake, undefined);
  assert.equal(count(w, "load"), 1);
});

test("a table's place in the tree, from its SQL name in any case, with nothing of the table read", async () => {
  const w = world();
  w.tables = [{ schema: "", table: "Trips" }];
  const at = await w.sql.place({ kind: "lakehouse", workspace: "WS", item: "OLD", schema: "dbo", table: "trips" });
  assert.deepEqual(at, { workspace: "ws", item: "old.Lakehouse", schema: "", table: "Trips" }, "spelled as OneLake lists it");
  assert.equal(count(w, "load"), 0, "no metadata asked for");
  await assert.rejects(w.sql.place({ ...ref(), table: "gone" }), /there is no table gone in old\.Lakehouse/);
});
