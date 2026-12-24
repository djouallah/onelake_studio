// host.js: the page's whole reach. What is under test is the boundary — which methods a
// page can name, and that the one input able to steer DuckDB at a file (a table's
// metadata location) comes from the host's own store, never from the page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createHostMethods, answer } = require("../../core/host.js");

const LOC = "abfss://ws@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Tables/dbo/t/metadata/v1.metadata.json";

function fixture() {
  const calls = [];
  const onelake = {
    table: async (lh, t) => { calls.push(["table", lh, t]); return { metadataLocation: LOC }; },
    peek: async () => ({ rows: [] }), files: async () => [],
    rowsOutOfReach: async (lh, t) => { calls.push(["rowsOutOfReach", lh, t]); return true; },
    readBytes: async (ws, path, o) => { calls.push(["readBytes", ws, path, o]); return new Uint8Array([1, 2, 3]); },
  };
  const engine = {
    call: async (method, args, emit) => {
      calls.push(["engine", method, args]);
      if (method === "stream") { emit({ fields: [], rows: [], numRows: 0 }); return { numRows: 0 }; }
      return { method };
    },
    copyToTemp: async (key, bytes) => { if (typeof bytes === "function") bytes = await bytes(); calls.push(["copy", key, bytes.length]); return "/tmp/copy"; },
  };
  const methods = createHostMethods({ onelake, engine });
  const ask = async (method, args) => {
    const out = [];
    await answer({ methods, engine }, { id: 7, method, args }, m => out.push(m));
    return out;
  };
  return { calls, ask };
}


test("Save: a page names a .sql or model file on disk or in a lakehouse's Files/, and nothing else", async () => {
  const asked = [];
  const methods = createHostMethods({ onelake: {}, engine: {}, saveFileText: async x => { asked.push(x); } });
  const save = x => methods["host.saveFileText"](x);
  await save({ disk: "C:\\work\\q.sql", text: "select 1", extra: "dropped" });
  await save({ workspace: "ws", path: "/lh.Lakehouse/Files/models/sales.yaml", text: "version: 1" });
  await save({ workspace: "ws", path: "lh.Lakehouse/Files/sales.bim" });
  await save({ workspace: "ws", path: "lh.Lakehouse/Context/Semantic Views/sales/sales_semantic_view.yaml", text: "version: 0.2.0.dev0" });
  assert.deepEqual(asked, [
    { disk: "C:\\work\\q.sql", text: "select 1" },
    { workspace: "ws", path: "lh.Lakehouse/Files/models/sales.yaml", text: "version: 1" },
    { workspace: "ws", path: "lh.Lakehouse/Files/sales.bim", text: "" },
    { workspace: "ws", path: "lh.Lakehouse/Context/Semantic Views/sales/sales_semantic_view.yaml", text: "version: 0.2.0.dev0" },
  ]);
  await assert.rejects(save({ disk: "C:\\Users\\me\\.ssh\\config", text: "x" }), /only a \.sql, \.bim or \.yaml file/);
  await assert.rejects(save({ workspace: "ws", path: "lh.Lakehouse/Tables/dbo/t/x.sql", text: "x" }), /in a lakehouse's Files\//);
  await assert.rejects(save({ workspace: "ws", path: "lh.Lakehouse/Files/../Tables/x.sql", text: "x" }), /in a lakehouse's Files\//);
  await assert.rejects(save({ path: "lh.Lakehouse/Files/x.sql", text: "x" }), /in a lakehouse's Files\//, "no workspace");
  await assert.rejects(save({ workspace: "ws", path: "lh.Lakehouse/Files/x.csv", text: "x" }), /in a lakehouse's Files\//);
  // In Context/, a view's own .yaml and nothing else.
  await assert.rejects(save({ workspace: "ws", path: "lh.Lakehouse/Context/notes.yaml", text: "x" }), /Save writes a semantic view's own \.yaml/);
  await assert.rejects(save({ workspace: "ws", path: "lh.Lakehouse/Context/Semantic Views/sales/x.sql", text: "x" }), /Save writes a semantic view's own \.yaml/);
  await assert.rejects(save({ workspace: "ws", path: "lh.Lakehouse/Context/Semantic Views/sales/sub/x.yaml", text: "x" }), /Save writes a semantic view's own \.yaml/);
  await assert.rejects(save({ workspace: "ws", path: "lh.Lakehouse/Context/Semantic Views/../x.yaml", text: "x" }), /Save writes a semantic view's own \.yaml/);
  await assert.rejects(save({ workspace: "ws", path: "lh.Lakehouse/SystemContext/Semantic Views/sales/s.yaml", text: "x" }), /read-only/);
  assert.equal(asked.length, 4, "nothing refused reached the host");
  await assert.rejects(createHostMethods({ onelake: {}, engine: {} })["host.saveFileText"]({ disk: "q.sql" }), /not available here/);
});

test("a model's tables reach the host as the page names them: by GUIDs, or by lakehouse name in a workspace", async () => {
  const asked = [];
  const methods = createHostMethods({ onelake: {}, engine: {}, nameTables: async list => { asked.push(...list); return list.map(() => "x"); } });
  await methods["onelake.nameTables"]([
    { workspace: "w-guid", item: "i-guid", schema: "mart", table: "a", extra: "dropped" },
    { workspaceName: "power bi", itemName: "nem", schema: "mart", table: "b" },
    { workspaceName: "power bi", itemName: "nem", table: "c" },
  ]);
  assert.deepEqual(asked, [
    { workspace: "w-guid", item: "i-guid", schema: "mart", table: "a" },
    { workspaceName: "power bi", itemName: "nem", schema: "mart", table: "b" },
    { workspaceName: "power bi", itemName: "nem", schema: "dbo", table: "c" },
  ]);
});

test("a model's tables' DuckLake snapshots: asked of the engine by SQL name, none from an engine with no lake", async () => {
  const asked = [];
  const engine = { tableSnapshots: async names => { asked.push(...names); return names.map((_, i) => i + 7); } };
  assert.deepEqual(await createHostMethods({ onelake: {}, engine })["lake.snapshots"]({ names: ["w.lh.dbo.a", 3] }), [7, 8]);
  assert.deepEqual(asked, ["w.lh.dbo.a", "3"]);
  assert.deepEqual(await createHostMethods({ onelake: {}, engine: {} })["lake.snapshots"]({ names: ["w.lh.dbo.a"] }), [null]);

  // lake.tableMeta returns { snap, rows } when tableMeta exists, falling back to tableSnapshots or null.
  const metaEngine = { tableMeta: async names => names.map((_, i) => ({ snap: i + 1, rows: (i + 1) * 100 })) };
  assert.deepEqual(await createHostMethods({ onelake: {}, engine: metaEngine })["lake.tableMeta"]({ names: ["w.lh.dbo.a", "w.lh.dbo.b"] }),
    [{ snap: 1, rows: 100 }, { snap: 2, rows: 200 }]);
  assert.deepEqual(await createHostMethods({ onelake: {}, engine })["lake.tableMeta"]({ names: ["w.lh.dbo.a"] }), [{ snap: 7, rows: null }]);
  assert.deepEqual(await createHostMethods({ onelake: {}, engine: {} })["lake.tableMeta"]({ names: ["w.lh.dbo.a"] }), [null]);
});

test("Keep offline: a page names a model and on or off, and nothing else", async () => {
  const asked = [];
  const methods = createHostMethods({ onelake: {}, engine: {},
    offlineState: async x => { asked.push(["state", x]); return { on: false }; },
    setOffline: async x => { asked.push(["set", x]); return { on: x.on }; } });
  assert.deepEqual(await methods["model.offlineState"]({ workspace: "ws", model: "m", tables: ["x"] }), { on: false });
  assert.deepEqual(await methods["model.setOffline"]({ workspace: "ws", model: "m", on: true, tables: ["x"] }), { on: true });
  assert.deepEqual(await methods["model.setOffline"]({ workspace: "ws", model: "m", on: "yes" }), { on: false }, "only true is on");
  assert.deepEqual(asked, [["state", { workspace: "ws", model: "m" }], ["set", { workspace: "ws", model: "m", on: true }], ["set", { workspace: "ws", model: "m", on: false }]]);
  await assert.rejects(methods["model.setOffline"]({ model: "m", on: true }), /needs a semantic model/);
  await assert.rejects(createHostMethods({ onelake: {}, engine: {} })["model.offlineState"]({ workspace: "ws", model: "m" }), /not available here/);
});

test("a table's metadata carries its SQL name", async () => {
  const { ask } = fixture();
  const [msg] = await ask("onelake.table", [{ workspace: "ws", item: "lh.Lakehouse", schema: "dbo", table: "t" }]);
  assert.equal(msg.value.sqlName, "ws.lh.dbo.t");
});

test("a tab can ask whether a table's rows are out of reach", async () => {
  const { ask } = fixture();
  const [msg] = await ask("onelake.rowsOutOfReach", [{ workspace: "ws", item: "lh.Lakehouse", schema: "dbo", table: "t" }]);
  assert.equal(msg.value, true);
});

test("the engine is reachable through its page methods only", async () => {
  const { ask } = fixture();
  for (const m of ["query", "cancel", "info"]) {
    const [r] = await ask(m, ["select 1"]);
    assert.equal(r.type, "result", m);
  }
  const streamed = await ask("stream", ["select 1"]);
  assert.deepEqual(streamed.map(m => m.type), ["batch", "result"], "a stream posts its batches, then the result");
  for (const m of ["openTable", "copyToTemp", "registerFileBuffer", "constructor", "toString", undefined]) {
    const [r] = await ask(m, []);
    assert.equal(r.type, "error", String(m));
    assert.match(r.message, /unknown method/);
  }
});

test("bytes cross as base64; a range is passed on only in its one valid shape", async () => {
  const { ask, calls } = fixture();
  const rangeOf = async range => {
    const [r] = await ask("onelake.readBytes", [{ workspace: "ws", path: "lh/Files/a", range }]);
    assert.equal(r.value.base64, Buffer.from([1, 2, 3]).toString("base64"));
    return calls.findLast(c => c[0] === "readBytes")[3].range;
  };
  assert.equal(await rangeOf("bytes=0-15"), "bytes=0-15");
  assert.equal(await rangeOf("bytes=16-"), "bytes=16-");
  for (const bad of ["bytes=0-15, 20-30", "bytes=-5", "0-15", "bytes=0-15\r\nx: y", 15, null]) {
    assert.equal(await rangeOf(bad), undefined, String(bad));
  }
});

test("what a page asks for has a size: a file's bytes, a local copy, and a peek's rows", async () => {
  const { ask, calls } = fixture();
  await ask("onelake.readBytes", [{ workspace: "ws", path: "lh/Files/a", range: "bytes=16-" }]);
  assert.equal(calls.findLast(c => c[0] === "readBytes")[3].maxBytes, 64 * 1024 * 1024, "an open range too");
  await ask("onelake.localCopy", [{ workspace: "ws", path: "lh/Files/db.sqlite" }]);
  assert.equal(calls.findLast(c => c[0] === "readBytes")[3].maxBytes, 200e6);

  const limits = [];
  const onelake = { peek: async (lh, t, run, limit) => { limits.push(limit); return { rows: [] }; } };
  const peek = (engine, limit) => createHostMethods({ onelake, engine })["onelake.peek"]({ workspace: "ws", item: "lh", table: "t", limit });
  await peek({}, 1000);
  await peek({}, 1e12);
  await peek({ maxRows: 5000 }, 1e12);
  await peek({ maxRows: 5000 }, 20);
  await peek({}, undefined);
  await peek({}, "many");
  assert.deepEqual(limits, [1000, 200_000, 5000, 20, undefined, undefined]);
});

test("a local copy is the host's: the page gets a path, the bytes never cross", async () => {
  const { calls, ask } = fixture();
  const [r] = await ask("onelake.localCopy", [{ workspace: "ws", path: "lh/Files/db.sqlite" }]);
  assert.equal(r.value, "/tmp/copy");
  assert.deepEqual(calls.find(c => c[0] === "copy"), ["copy", "ws/lh/Files/db.sqlite@", 3]);
});

test("a semantic model is kept from a OneLake file or its local copy, and no other file", async () => {
  const kept = [];
  const methods = createHostMethods({
    onelake: {}, engine: {}, modelsDir: "/cache/models",
    semviews: { put: async (name, path) => { kept.push(path); return { name, path }; } },
  });
  const keep = async path => {
    const out = [];
    await answer({ methods, engine: {} }, { id: 1, method: "semantic.keep", args: [{ name: "m", schema: "ws", path }] }, m => out.push(m));
    return out[0];
  };
  const inLake = "abfss://ws@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Files/m.yaml";
  assert.equal((await keep(inLake)).type, "result");
  assert.equal((await keep("/cache/models/a/ws/m.yaml")).type, "result");
  for (const bad of ["abfss://../../secret.yaml", "abfss://x/../../secret.bim", "/home/me/secret.yaml", "/cache/models/../secret.yaml"]) {
    const r = await keep(bad);
    assert.equal(r.type, "error", bad);
    assert.match(r.message, /not a semantic model's local copy/, bad);
  }
  assert.deepEqual(kept, [inLake, "/cache/models/a/ws/m.yaml"]);

  // With no folder of local copies, a OneLake file is the only one there is.
  const none = createHostMethods({ onelake: {}, engine: {}, semviews: { put: async (name, path) => { kept.push(path); return {}; } } });
  await none["semantic.keep"]({ name: "m", schema: "ws", path: inLake });
  await assert.rejects(none["semantic.keep"]({ name: "m", schema: "ws", path: "/home/me/secret.yaml" }), /not a semantic model's local copy/);
  assert.equal(kept.length, 3);
});

test("a failure is posted, never dropped, and a Stop says so", async () => {
  const { ask } = fixture();
  const [r] = await ask("onelake.table", [null]);
  assert.equal(r.type, "error");
  assert.ok(r.message);
  assert.equal(r.cancelled, false, "a failure is not a Stop");

  const engine = { call: async () => { throw Object.assign(new Error("Interrupted!"), { cancelled: true }); } };
  const posted = [];
  await answer({ methods: {}, engine }, { id: 8, method: "query", args: ["select 1"] }, m => posted.push(m));
  assert.deepEqual(posted, [{ type: "error", id: 8, message: "Interrupted!", cancelled: true }]);
});

test("saving goes through the host's save function: text as given, a OneLake file read by the host", async () => {
  const saved = [];
  const onelake = { readBytes: async (ws, path) => Buffer.from(`bytes of ${ws}/${path}`) };
  const methods = createHostMethods({ onelake, engine: {},
    saveFile: async (name, bytes) => { if (typeof bytes === "function") bytes = await bytes(); saved.push([name, Buffer.from(bytes).toString()]); return `/out/${name}`; } });
  const ask = async args => { const out = []; await answer({ methods, engine: {} }, { id: 1, method: "host.saveFile", args }, m => out.push(m)); return out[0]; };
  assert.equal((await ask([{ name: "q.csv", text: "a,b\r\n1,2" }])).value, "/out/q.csv");
  assert.equal((await ask([{ name: "../../etc/x:y.parquet", workspace: "ws", path: "lh/Files/x.parquet" }])).value,
    "/out/.._.._etc_x_y.parquet", "a name cannot steer the dialog's folder");
  assert.deepEqual(saved, [["q.csv", "a,b\r\n1,2"], [".._.._etc_x_y.parquet", "bytes of ws/lh/Files/x.parquet"]]);
  const none = createHostMethods({ onelake, engine: {} });
  const out = [];
  await answer({ methods: none, engine: {} }, { id: 2, method: "host.saveFile", args: [{ name: "a", text: "" }] }, m => out.push(m));
  assert.equal(out[0].type, "error", "no save function, no save");
});

test("Publish: a page names a semantic view of a lakehouse, and is told what Fabric did", async () => {
  const asked = [];
  const methods = createHostMethods({ onelake: {}, engine: {}, publishView: async x => { asked.push(x); return { modelId: "m", warnings: ["w1"] }; } });
  assert.equal(await methods["fabric.publishView"]({ workspace: "ws", item: "data.Lakehouse", view: "sales", extra: 1 }),
    "Published sales: Fabric made its model, sales, with 1 warning: w1");
  assert.deepEqual(asked, [{ workspace: "ws", item: "data.Lakehouse", view: "sales" }]);
  await assert.rejects(methods["fabric.publishView"]({ workspace: "ws", item: "data.Lakehouse", view: "../x" }), /needs a semantic view/);
  await assert.rejects(createHostMethods({ onelake: {}, engine: {} })["fabric.publishView"]({ workspace: "ws", item: "i", view: "v" }), /not available here/);
});

test("engineIdleMs: more minutes than a timer holds is the most it holds, not a timer that fires at once", () => {
  const { createSettings } = require("../../core/settings.js");
  assert.equal(createSettings((k, d) => (k === "engineIdleMinutes" ? 100_000 : d)).engineIdleMs(), 2 ** 31 - 1);
});

test("engineIdleMs setting: defaults to 5 minutes, 0 disables, custom values honoured", () => {
  const { createSettings } = require("../../core/settings.js");
  let idleMinutes = undefined;
  const settings = createSettings((k, d) => (k === "engineIdleMinutes" && idleMinutes !== undefined ? idleMinutes : d));
  assert.equal(settings.engineIdleMs(), 5 * 60 * 1000);
  idleMinutes = 0;
  assert.equal(settings.engineIdleMs(), 0);
  idleMinutes = 2.5;
  assert.equal(settings.engineIdleMs(), 150_000);
  idleMinutes = -1;
  assert.equal(settings.engineIdleMs(), 5 * 60 * 1000);
});
