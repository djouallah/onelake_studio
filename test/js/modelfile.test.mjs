// models.js modelFile: a model file on this machine, and the workspace its tables are in. Its tables
// are OneLake's; the workspace comes from its Direct Lake expression, else the one it was opened in
// before, else the workspaces whose kept listing holds its lakehouses. The cache alone: no request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { createModels } = require("../../core/models/models.js");
// The real dax-sql (vendored): formatOf, directLakeTables and the rest are its. `asRead`: dax-sql's readModel standing
// for a model file read as `bim`, which these tests are about what is done with, not how it is read.
const { semantic, bundle } = await import("./daxsql.mjs");
const asRead = bim => ({ ...bundle, readModel: () => ({ bim: structuredClone(bim), skipped: [] }) });

const URL_ = "https://onelake.dfs.fabric.microsoft.com/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0/11111111-2222-3333-4444-555555555555";
const OSSIE = "version: 0.3.0.dev0\nname: sales\ndatasets:\n  - name: fct_sales\n";
// A table named <lakehouse>.<schema>.<table>, as ossieToTmsl writes `source: lake.dbo.fct_sales`.
const named = { model: { tables: [{ name: "fct_sales", partitions: [{ source: { type: "entity", schemaName: "lake.dbo", entityName: "fct_sales" } }] }] } };
const byExpression = { model: {
  expressions: [{ name: "DirectLake", expression: [`    Source = AzureStorage.DataLake("${URL_}", [HierarchicalNavigation=true])`] }],
  tables: [{ name: "fct_sales", partitions: [{ source: { type: "entity", expressionSource: "DirectLake", schemaName: "dbo", entityName: "fct_sales" } }] }],
} };

const ITEMS = {
  aemo: [{ name: "lake.Lakehouse", kind: "Lakehouse" }],
  "sales-dev": [{ name: "lake.Lakehouse", kind: "Lakehouse" }, { name: "other.Warehouse", kind: "Warehouse" }],
  empty: [{ name: "nb.Notebook", kind: "Notebook" }],
};

async function setup({ bim = named, views = [], items = ITEMS, compiler = asRead(bim), fabric = {}, onelake = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "modelfile-"));
  const models = createModels({
    onelake: {
      cached: {
        workspaces: async () => ({ value: Object.keys(items), at: 0 }),
        items: async ws => (items[ws] ? { value: items[ws], at: 0 } : null),
      },
      itemNamed: async () => ({ workspace: "aemo", item: "lake.Lakehouse" }),
      ...onelake,
    },
    fabric, semviews: { list: async () => views, placement: async () => null },
    modules: async () => ({ semantic, compiler }),
    modelsFolder: () => dir, account: () => "a", oldModels: join(dir, "old"),
    nameTables: async () => [], notify() {}, onModelChanged() {}, log() {},
  });
  const file = async (name, text = OSSIE) => { const p = join(dir, name); await writeFile(p, text); return p; };
  return { models, file, done: () => rm(dir, { recursive: true, force: true }) };
}

test("tables named by lakehouse: no workspace yet, and the ones that hold that lakehouse to pick from", async () => {
  const { models, file, done } = await setup();
  const f = await models.modelFile(await file("sales.yaml"));
  assert.equal(f.workspace, null);
  assert.equal(f.model, "sales");
  assert.equal((await models.modelFile(await file("oss_dax_dialect.ossie.yaml"))).model, "oss_dax_dialect");
  assert.deepEqual(f.lakehouses, ["lake"]);
  assert.deepEqual(f.choices, ["aemo", "sales-dev"]);
  assert.deepEqual(f.all, ["aemo", "sales-dev", "empty"]);
  assert.match(f.text, /^version:/);
  await done();
});

test("opened before: the same workspace, while it still holds the lakehouse", async () => {
  const views = [];
  const { models, file, done } = await setup({ views });
  const path = await file("sales.yaml");
  views.push({ name: "Sales", schema: "sales-dev", path });
  const f = await models.modelFile(path);
  assert.equal(f.workspace, "sales-dev");
  assert.equal(f.model, "Sales", "its name as it was kept");
  views[0] = { name: "sales", schema: "empty", path };
  assert.equal((await models.modelFile(path)).workspace, null, "a workspace without it any more asks again");
  await done();
});

test("a Direct Lake expression says its workspace: nothing to ask", async () => {
  const { models, file, done } = await setup({ bim: byExpression });
  const f = await models.modelFile(await file("nem.bim", JSON.stringify(byExpression)));
  assert.equal(f.workspace, "aemo");
  assert.equal(f.model, "nem");
  await done();
});

test("a YAML file that is not Ossie is no model, said as such", async () => {
  const { models, file, done } = await setup();
  await assert.rejects(models.modelFile(await file("dbt_project.yml", "name: x\nmodels:\n")),
    e => e.notModel && /not an Apache Ossie model/.test(e.message));
  await done();
});

test("a model that reads no lakehouse is refused", async () => {
  const { models, file, done } = await setup({ bim: { model: { tables: [{ name: "t" }] } } });
  await assert.rejects(models.modelFile(await file("x.yaml")), /reads no lakehouse/);
  await done();
});

test("a local copy of an earlier Ossie spec is read as it is, never rewritten, with no request", async () => {
  // dax-sql's part, stood in for: it reads either spec and writes the one of now.
  let written = 0;
  const compiler = {
    parseYaml: text => ({ name: /^name: (.*)$/m.exec(text)[1], broken: /broken/.test(text) }),
    ossieToTmsl: doc => { if (doc.broken) throw new Error("not read"); return { name: doc.name, model: { tables: [] } }; },
    tmslToOssie: (bim, name) => ({ version: "0.3.0.dev0", name: bim.name ?? name }),
    stringifyYaml: doc => { written++; return `version: ${doc.version}\nname: ${doc.name}\n`; },
  };
  const { models, done } = await setup({ compiler });
  const { mkdir, readFile } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  const n = { kind: "semanticModel", workspace: "aemo", model: "NEM Sales", modelId: "m1" };
  const path = models.modelPath(n);
  await mkdir(dirname(path), { recursive: true });
  // fabric is {} here: a read of Fabric would throw.
  const before = "version: 0.2.0.dev0\nname: NEM Sales\ncustom_extensions: []\n";
  await writeFile(path, before);
  // Opened: the copy as it is, on disk too.
  assert.equal((await models.fetchModel(n)).text, before);
  assert.equal(await readFile(path, "utf8"), before);
  assert.equal(written, 0);
  await done();
});

test("a semantic view's model, whose definition Fabric refuses to everyone, is said so, and asked of Fabric once", async () => {
  let asked = 0;
  const { models, done } = await setup({ fabric: { listItems: async () => [], getBim: async () => {
    asked++;
    throw new Error("Exporting the model definition failed — Dataset Workload failed to export the dataset with dataset id 2611abb8. " +
      "Cannot export artifact. Semantic model is configured by service apps and has denied access to read the model.");
  } } });
  const n = { kind: "semanticModel", workspace: "tmp", model: "lakeci", modelId: "2611abb8" };
  await assert.rejects(models.fetchModel(n), e => {
    assert.equal(e.unsupported, true);
    assert.match(e.message, /^lakeci is the model Fabric's Publish made of a semantic view, .*Context\/Semantic Views\/lakeci/);
    return true;
  });
  assert.equal(models.unsupportedModels.get(models.modelKey(n)), "a semantic view's model");
  assert.equal(asked, 1);
  await done();
});

test("a semantic view's model is read from the TMDL Fabric wrote of the view, the one whose metadata.json names it", async () => {
  const WS = "8c945c1a-f25e-4f19-a7ad-c3a7bfbd0fc9", LH = "8775fcab-f8f0-497a-b1d8-7a0cd3133d09";
  const tmdl = ["createOrReplace", "\tdatabase v", "\t\tmodel Model", "\t\t\ttable t",
    "\t\t\t\tcolumn a", "\t\t\t\t\tdataType: int64", "\t\t\t\t\tsourceColumn: a",
    "\t\t\t\tpartition t = entity", "\t\t\t\t\tmode: directLake", "\t\t\t\t\tsource",
    "\t\t\t\t\t\tentityName: t", "\t\t\t\t\t\tschemaName: dbo", "\t\t\t\t\t\texpressionSource: E",
    "\t\t\texpression E =", `\t\t\t\t\tAzureStorage.DataLake("https://onelake.dfs.fabric.microsoft.com/${WS}/${LH}")`, ""].join("\n");
  const stored = {
    "other.Lakehouse/SystemContext/Semantic Views/v/metadata.json": '{"modelObjectId":"another-model"}',
    "lake.Lakehouse/SystemContext/Semantic Views/v/metadata.json": `{"workspaceId":"${WS}","modelObjectId":"M1"}`,
    "lake.Lakehouse/SystemContext/Semantic Views/v/v.tmdl": tmdl,
  };
  const { models, done } = await setup({
    fabric: {
      getBim: async () => { throw new Error("Cannot export artifact. Semantic model is configured by service apps and has denied access to read the model."); },
      listItems: async () => [{ name: "bare", type: "Lakehouse" }, { name: "other", type: "Lakehouse" }, { name: "wh", type: "Warehouse" }, { name: "lake", type: "Lakehouse" }],
    },
    onelake: {
      readBytes: async (ws, p) => {
        if (!(p in stored)) throw Object.assign(new Error(`Reading ${p} failed (HTTP 404)`), { status: 404 });
        return Buffer.from(stored[p]);
      },
      files: async (lh, dir) => Object.keys(stored).filter(p => p.startsWith(`${lh.item}/${lh.area}/${dir}/`))
        .map(p => ({ name: p.split("/").pop(), path: p, isDir: false })),
    },
    compiler: { ...bundle, tmslToOssie: doc => ({ name: doc.name, tables: doc.model.tables.map(t => t.name) }), stringifyYaml: o => JSON.stringify(o) },
  });
  const n = { kind: "semanticModel", workspace: "tmp", model: "v", modelId: "m1" };
  const { text } = await models.fetchModel(n);
  assert.deepEqual(JSON.parse(text), { name: "v", tables: ["t"] });
  assert.equal(models.unsupportedModels.has(models.modelKey(n)), false);
  await done();
});

// A Fabric semantic view's YAML names its tables schema.table (`source: dbo.fct_sales`), in no lakehouse: Fabric reads
// them in the one the YAML is in. From disk: the one picked for the file before, else every cached lakehouse holding them all.
const bare = { model: { tables: [
  { name: "fct_sales", partitions: [{ source: { type: "entity", schemaName: "dbo", entityName: "fct_sales" } }] },
  { name: "dim_date", partitions: [{ source: { type: "entity", schemaName: "dbo", entityName: "dim_date" } }] },
] } };
const TABLES = {
  "aemo/lake.Lakehouse": [{ schema: "dbo", table: "fct_sales" }, { schema: "dbo", table: "dim_date" }],
  "sales-dev/lake.Lakehouse": [{ schema: "dbo", table: "fct_sales" }],
  "sales-dev/other.Warehouse": [{ schema: "dbo", table: "fct_sales" }, { schema: "dbo", table: "dim_date" }],
};
const cachedWith = tables => ({
  cached: {
    workspaces: async () => ({ value: Object.keys(ITEMS), at: 0 }),
    items: async ws => (ITEMS[ws] ? { value: ITEMS[ws], at: 0 } : null),
    models: async () => ({ value: [] }),
    allTables: async () => new Map(),
    tables: async lh => (tables[`${lh.workspace}/${lh.item}`] ? { value: tables[`${lh.workspace}/${lh.item}`] } : null),
  },
});

test("tables named schema.table: the lakehouses holding them all, and every lakehouse to pick from", async () => {
  const { models, file, done } = await setup({ bim: bare, onelake: cachedWith(TABLES) });
  const f = await models.modelFile(await file("dax_context.ossie.yaml"));
  assert.equal(f.model, "dax_context", ".ossie.yaml is one extension: the model is not dax_context.ossie");
  assert.equal(f.lakehouse, null);
  assert.deepEqual(f.bare.map(b => `${b.schema}.${b.entity}`), ["dbo.fct_sales", "dbo.dim_date"]);
  assert.deepEqual(f.candidates, [{ workspace: "aemo", lakehouse: "lake" }], "a warehouse holding them is no lakehouse; one holding some is not one");
  assert.deepEqual(f.lakehousesAll, [{ workspace: "aemo", lakehouse: "lake" }, { workspace: "sales-dev", lakehouse: "lake" }]);
  // Placed there (dax-sql's catalog), they are named in it: lake.dbo.fct_sales, in that workspace.
  const yaml = ["version: 0.3.0.dev0", "name: dax_context", "datasets:",
    ...["fct_sales", "dim_date"].flatMap(t => [`  - name: ${t}`, `    source: dbo.${t}`, "    fields:", "      - name: k",
      "        expression:", "          dialects:", "            - dialect: ANSI_SQL", "              expression: k"]), ""].join("\n");
  const placed = semantic.bimOf("dax_context.ossie.yaml", yaml, bundle, { lakehouse: "lake" });
  assert.deepEqual(semantic.lakehousesOf(placed, "aemo"), [{ workspaceName: "aemo", itemName: "lake" }]);
  assert.deepEqual(semantic.bareTables(placed), []);
  await done();
});

test("tables named schema.table: the lakehouse picked for the file before, asked no more", async () => {
  const picked = { workspace: "sales-dev", lakehouse: "lake" };
  const again = await setup({ bim: bare, onelake: cachedWith(TABLES) });
  const p2 = await again.file("dax_context.ossie.yaml");
  // semviews keeps the pick by the file's path.
  const withPick = createModels({
    onelake: cachedWith(TABLES), fabric: {},
    semviews: { list: async () => [], placement: async p => (p === p2 ? picked : null) },
    modules: async () => ({ semantic, compiler: asRead(bare) }),
    modelsFolder: () => "x", account: () => "a", oldModels: "x/old",
    nameTables: async () => [], notify() {}, onModelChanged() {}, log() {},
  });
  const f = await withPick.modelFile(p2);
  assert.equal(f.workspace, "sales-dev");
  assert.equal(f.lakehouse, "lake");
  assert.equal(f.kept, true);
  await again.done();
});

test("a .tmdl that is one file of a Power BI project's definition is no model; a TMDL script is", async () => {
  const { models, file, done } = await setup();
  const one = await file("Sales.tmdl", "table Sales\n\tcolumn Amount\n\t\tdataType: double\n");
  await assert.rejects(models.modelFile(one), e => e.notModel === true);
  assert.equal(bundle.formatOf("m.tmdl", "/// x\ncreateOrReplace\n\n\tdatabase m\n\t\tmodel Model\n\t\t\ttable t\n"), "tmdl");
  assert.equal(bundle.formatOf("database.tmdl", "database m\n\tcompatibilityLevel: 1604\n"), null, "database.tmdl alone has no tables");
  await done();
});

test("a Python notebook is read from Fabric once and opened from its copy after, until a Refresh; a Spark one is refused", async () => {
  const { readFile } = await import("node:fs/promises");
  let kind = "jupyter_python", asked = 0;
  const nb = () => ({ nbformat: 4, metadata: { microsoft: { language_group: kind } }, cells: [{ cell_type: "code", source: [`${asked}`] }] });
  const { models, done } = await setup({ fabric: { getNotebook: async () => { asked++; return nb(); } } });
  const n = { kind: "notebook", workspace: "sales", notebook: "load", notebookId: "n1" };
  try {
    assert.equal(models.cachedNotebook(n), null);
    await assert.rejects(models.fetchNotebook(n, { offline: true }), /never opened here/);
    const first = await models.fetchNotebook(n);
    assert.equal(first.fresh, true);
    assert.ok(first.path.endsWith(join("a", "sales", "load.ipynb")), first.path);
    assert.equal(models.cachedNotebook(n), first.path);
    assert.deepEqual(await models.fetchNotebook(n), { path: first.path, fresh: false, edited: false });
    assert.equal(asked, 1, "the next open is the copy: no call");
    await models.staleNotebooks("sales");
    assert.equal(asked, 1, "a Refresh calls nothing itself");
    assert.deepEqual(await models.fetchNotebook(n, { offline: true }), { path: first.path, fresh: false, edited: false },
      "offline, the copy marked stale is still what there is");
    assert.equal((await models.fetchNotebook(n)).fresh, true, "online, the open after a Refresh reads Fabric");
    assert.equal(asked, 2);
    assert.deepEqual(JSON.parse(await readFile(first.path, "utf8")).cells[0].source, ["2"]);
    await models.fetchNotebook(n);
    assert.equal(asked, 2, "and once only");
    kind = "synapse_pyspark";
    await assert.rejects(models.fetchNotebook(n, { discard: true }), /Spark notebook/);
  } finally { await done(); }
});

// A Fabric that holds one notebook: what getNotebook reads, and what updateNotebook wrote.
function fabricNotebook(first) {
  const f = { held: first, reads: 0, writes: [] };
  f.getNotebook = async () => { f.reads++; return structuredClone(f.held); };
  f.updateNotebook = async (_ws, _id, nb) => { f.writes.push(nb); f.held = structuredClone(nb); };
  return f;
}
const PY = cells => ({ nbformat: 4, metadata: { microsoft: { language_group: "jupyter_python" } }, cells: cells.map(s => ({ cell_type: "code", source: [s] })) });

test("a notebook changed here keeps its changes on a click, and Publish sends them to Fabric", async () => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const fabric = fabricNotebook(PY(["a"]));
  const { models, done } = await setup({ fabric });
  const n = { kind: "notebook", workspace: "sales", notebook: "load", notebookId: "n1" };
  try {
    const { path } = await models.fetchNotebook(n);
    assert.equal(models.notebookEdited(n), false);
    // Saved by VS Code in its own layout: whitespace is no change.
    await writeFile(path, JSON.stringify(JSON.parse(await readFile(path, "utf8")), null, 4));
    assert.equal(models.notebookEdited(n), false, "layout alone is not an edit");
    await writeFile(path, JSON.stringify(PY(["a", "mine"])));
    assert.equal(models.notebookEdited(n), true);
    const reads = fabric.reads;
    assert.deepEqual(await models.fetchNotebook(n), { path, fresh: false, edited: true }, "a click keeps the changes");
    assert.equal(fabric.reads, reads, "and asks Fabric nothing");
    assert.deepEqual(await models.publishNotebook(n), { published: true });
    assert.deepEqual(fabric.held.cells.map(c => c.source[0]), ["a", "mine"]);
    assert.equal(models.notebookEdited(n), false, "published: nothing left to publish");
    // Fabric moves on; after a Refresh the copy, with no changes, is read again on the next click.
    fabric.held = PY(["theirs"]);
    await models.staleNotebooks("sales");
    assert.equal((await models.fetchNotebook(n)).fresh, true);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")).cells[0].source, ["theirs"]);
  } finally { await done(); }
});

test("Publish over a change made in Fabric meanwhile writes nothing, until overwrite; take theirs drops the copy's changes", async () => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const fabric = fabricNotebook(PY(["a"]));
  const { models, done } = await setup({ fabric });
  const n = { kind: "notebook", workspace: "sales", notebook: "load", notebookId: "n1" };
  try {
    const { path } = await models.fetchNotebook(n);
    await writeFile(path, JSON.stringify(PY(["mine"])));
    fabric.held = PY(["theirs"]);
    const first = await models.publishNotebook(n);
    assert.equal(first.conflict, true);
    assert.deepEqual(first.theirs.cells[0].source, ["theirs"], "what Fabric holds, for Take theirs");
    assert.equal(fabric.writes.length, 0, "nothing is written over their change");
    assert.deepEqual(await models.publishNotebook(n, { overwrite: true }), { published: true });
    assert.deepEqual(fabric.held.cells[0].source, ["mine"]);

    await writeFile(path, JSON.stringify(PY(["mine again"])));
    fabric.held = PY(["theirs again"]);
    const again = await models.publishNotebook(n);
    assert.equal(again.conflict, true);
    const reads = fabric.reads;
    const taken = await models.fetchNotebook(n, { discard: true, theirs: again.theirs });
    assert.equal(taken.fresh, true);
    assert.equal(fabric.reads, reads, "Take theirs keeps what the check read: no second call");
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")).cells[0].source, ["theirs again"]);
    assert.equal(models.notebookEdited(n), false);
    assert.equal(fabric.writes.length, 1);
  } finally { await done(); }
});

test("a copy with no record of when it last agreed with Fabric counts as changed: nothing is written over it", async () => {
  const { readFile, rm, writeFile } = await import("node:fs/promises");
  const { models, done } = await setup({ fabric: fabricNotebook(PY(["a"])) });
  const n = { kind: "notebook", workspace: "sales", notebook: "load", notebookId: "n1" };
  try {
    const { path } = await models.fetchNotebook(n);
    await writeFile(path, JSON.stringify(PY(["mine"])));
    await rm(`${path}.sync.json`);
    assert.equal(models.notebookEdited(n), true);
    await models.keepNotebook(n, PY(["theirs"]));
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")).cells[0].source, ["mine"]);
    assert.equal((await models.fetchNotebook(n)).edited, true);
  } finally { await done(); }
});

test("a definition read to learn what a notebook runs on is kept as its copy, never over changes made here", async () => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const fabric = fabricNotebook(PY(["a"]));
  const { models, done } = await setup({ fabric });
  const n = { kind: "notebook", workspace: "sales", notebook: "load", notebookId: "n1" };
  try {
    await models.keepNotebook(n, PY(["kept"]));
    const opened = await models.fetchNotebook(n);
    assert.deepEqual(opened.fresh, false);
    assert.equal(fabric.reads, 0, "the click after the check costs no call");
    assert.deepEqual(JSON.parse(await readFile(opened.path, "utf8")).cells[0].source, ["kept"]);
    await writeFile(opened.path, JSON.stringify(PY(["mine"])));
    await models.keepNotebook(n, PY(["newer"]));
    assert.deepEqual(JSON.parse(await readFile(opened.path, "utf8")).cells[0].source, ["mine"], "changes here are not overwritten");
    const spark = { kind: "notebook", workspace: "sales", notebook: "job", notebookId: "n2" };
    await models.keepNotebook(spark, { nbformat: 4, metadata: { microsoft: { language_group: "synapse_pyspark" } }, cells: [] });
    assert.equal(models.cachedNotebook(spark), null, "a Spark notebook is not kept");
  } finally { await done(); }
});

test("Publish with no copy, or a copy that is not JSON, says so and writes nothing", async () => {
  const { writeFile } = await import("node:fs/promises");
  const fabric = fabricNotebook(PY(["a"]));
  const { models, done } = await setup({ fabric });
  const n = { kind: "notebook", workspace: "sales", notebook: "load", notebookId: "n1" };
  try {
    await assert.rejects(models.publishNotebook(n), /no copy here to publish/);
    const { path } = await models.fetchNotebook(n);
    await writeFile(path, "{ not json");
    await assert.rejects(models.publishNotebook(n), /not a valid \.ipynb/);
    assert.equal(fabric.writes.length, 0);
  } finally { await done(); }
});

test("a notebook whose metadata no longer says Python is not published: Fabric would take it for another kind", async () => {
  const { writeFile } = await import("node:fs/promises");
  const fabric = fabricNotebook(PY(["a"]));
  const { models, done } = await setup({ fabric });
  const n = { kind: "notebook", workspace: "sales", notebook: "load", notebookId: "n1" };
  try {
    const { path } = await models.fetchNotebook(n);
    // As VS Code may save it: its kernelspec is the local Python's, the rest of its metadata as it was. Still Python.
    const saved = PY(["mine"]);
    saved.metadata.kernelspec = { name: "python3", display_name: "Python 3.12.10" };
    await writeFile(path, JSON.stringify(saved));
    assert.deepEqual(await models.publishNotebook(n), { published: true });
    // Its Fabric metadata gone: refused, nothing written.
    await writeFile(path, JSON.stringify({ nbformat: 4, metadata: { kernelspec: { name: "python3" } }, cells: [] }));
    await assert.rejects(models.publishNotebook(n), /no longer says it is a Python notebook/);
    assert.equal(fabric.writes.length, 1);
  } finally { await done(); }
});
