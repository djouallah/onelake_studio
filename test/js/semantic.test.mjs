// page/semantic.js: which YAML in Files/ is an Apache Ossie model, and opens as one.
import { test } from "node:test";
import assert from "node:assert/strict";

// The real dax-sql (vendored), which semantic.js reads models with.
import { bundle } from "./daxsql.mjs";
const { formatOf, publishRefusalLines } = await import("../../page/semantic.js");
// What Model's YAML is coloured by: the spec's own dialect (dax-sql's OSSIE), and for a Fabric view what Publish refuses.
const STANDARD = bundle.OSSIE.dialects.standard;

test("an Ossie model is told from any other YAML by its text (dax-sql's formatOf)", async () => {
  const ossie = "# models/aac/model.bim as Apache Ossie\nversion: 0.3.0.dev0\nname: aac\ndatasets:\n  - name: dim_calendar\n";
  assert.equal(await formatOf("aac.yaml", ossie), "ossie");
  assert.equal(await formatOf("A.YML", ossie), "ossie");
  assert.equal(await formatOf("schema.yml", "version: 2\nmodels:\n  - name: stg_orders\n"), null, "a dbt schema.yml is a document");
  assert.equal(await formatOf("x.yaml", "steps:\n  datasets:\n    - x\nversion: 1\n"), null, "datasets must be at the top level");
  assert.equal(await formatOf("x.yaml", ""), null);
  assert.equal(await formatOf("C:/models/ws/Sales.bim", "{}"), "tmsl");
});

test("only a statement about a semantic model waits for the views", async () => {
  const { aboutModels } = await import("../../page/semantic.js");
  for (const sql of ['SELECT AGG("x") FROM ws.m_semanticmodel', "SHOW SEMANTIC VIEWS", "show semantic metrics in ws.m_semanticmodel",
                     "DESCRIBE ws.m_semanticmodel"]) assert.equal(aboutModels(sql), true, sql);
  // Nor is a shorter name a model's.
  for (const sql of ["SHOW ALL TABLES;", "SELECT * FROM w.lh.dbo.t", "SELECT 1", "SELECT AGG(Total) FROM shop", "DESCRIBE ws.SHOP"]) {
    assert.equal(aboutModels(sql), false, sql);
  }
});

test("Explore's upper bound on a date takes in that whole day, on a timestamp too", async () => {
  const { modelSql, buildQuery } = await import("../../page/explore/explore.js");
  const column = id => (id === "t.d" ? { table: "t", name: "d", type: "date" } : id === "t.s" ? { table: "t", name: "s", type: "text" } : null);
  const where = (...w) => modelSql({ select: { d: "t.d" }, where: w }, column);
  assert.match(where(["t.d", "<=", "2026-01-31"]), /"?d"? < DATE '2026-02-01'/);
  assert.match(where(["t.d", "between", "2026-01-01", "2026-12-31"]), /"?d"? >= DATE '2026-01-01' AND .*"?d"? < DATE '2027-01-01'/);
  // A date in text is compared as text, and nothing else moves.
  assert.match(where(["t.s", "<=", "2026-01-31"]), /<= '2026-01-31'/);
  assert.match(where(["t.d", ">=", "2026-01-31"]), />= DATE '2026-01-31'/);
  // A column named as one of an object's own methods is a column.
  assert.ok(buildQuery({ rows: ["t.constructor"], cols: [], values: [], filters: [] }));
});

test("a visual asks for as many rows as the host's row limit, and Top N stays under it", async () => {
  const { buildQuery, setRowCap } = await import("../../page/explore/explore.js");
  const shelves = (extra = {}) => ({ rows: ["t.a"], cols: [], values: [], filters: [], ...extra });
  setRowCap(200000);
  assert.equal(buildQuery(shelves()).top, 200000);
  assert.equal(buildQuery(shelves({ top: 10 })).top, 10);
  setRowCap(3);
  assert.equal(buildQuery(shelves({ top: 10 })).top, 3);
  assert.equal(buildQuery(shelves(), { cap: 0 }).top, undefined, "the CSV asks for all of them");
  setRowCap(0);
  assert.equal(buildQuery(shelves()).top, 3, "no number keeps the last one");
  setRowCap(5000);
});

// A semantic model's one SQL name, and the ones a statement names that are not open yet.
test("a model is ws.model_semanticmodel, and a statement's unopened models are found", async () => {
  const { modelSqlName, unopenedModels, defineView } = await import("../../page/semantic.js");
  assert.equal(modelSqlName("a ws", "Sales"), '"a ws".Sales_semanticmodel');
  assert.deepEqual(await unopenedModels('SELECT AGG(x) FROM "a ws"."Sales Model_semanticmodel" JOIN b.c_semanticmodel ON 1=1'),
    [{ workspace: "a ws", model: "Sales Model" }, { workspace: "b", model: "c" }]);
  // Each once; not in a string or a comment; a table's name is not a model's.
  assert.deepEqual(await unopenedModels("SELECT * FROM w.m_semanticmodel, w . M_semanticmodel"), [{ workspace: "w", model: "m" }]);
  assert.deepEqual(await unopenedModels("SELECT 'w.m_semanticmodel' -- w.m_semanticmodel\n/* w.m_semanticmodel */"), []);
  assert.deepEqual(await unopenedModels("SELECT * FROM w.lh.dbo.t, w.lh.dbo.x_semanticmodel, x_semanticmodel"), []);
  // In the engine's catalog, where it is listed, it is the same model.
  assert.deepEqual(await unopenedModels("SELECT * FROM onelake.w.m_semanticmodel"), [{ workspace: "w", model: "m" }]);
  await assert.rejects(defineView("Sales", "Sales.bim", "{}"), /<workspace>\.<model>_semanticmodel: Sales has no workspace/);
});

test("Model's YAML colours a model's file and changes none of its text", async () => {
  const { prettyModelText, PRETTY_MAX } = await import("../../page/explore/pretty.js");
  const plain = html => html.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  const yaml = [
    "# a model",
    "name: nyc_taxi",
    "tables:",
    "  - name: 'fact & </script>'",
    "    rows: 12.5   # a comment",
    "    hidden: true",
    "    expression: |",
    "      CALCULATE(SUM(t[a]), t[b] = \"x: y\")",
    "",
    "      -- still the block",
    "    url: http://a#b\r",
    "  -",
  ].join("\n");
  const y = prettyModelText(yaml, "yaml");
  assert.equal(plain(y), yaml);
  assert.ok(!y.includes("</script>") && y.includes("&amp;"), "a value is escaped");
  assert.match(y, /<span class="tk-key">name<\/span>:/);
  assert.match(y, /<span class="tk-com"># a comment<\/span>/);
  assert.match(y, /<span class="tk-num">12\.5<\/span>/);
  assert.match(y, /<span class="tk-lit">true<\/span>/);
  assert.ok(!/tk-key">\s*CALCULATE/.test(y), "a block's lines are not keys");

  const bim = '{"model":{"name":"m","n":3,"ok":false,"x":null,"s":"a</script>\\"b"}}';
  const j = prettyModelText(bim, "bim");
  assert.equal(plain(j), JSON.stringify(JSON.parse(bim), null, 2));
  assert.ok(!j.includes("</script>"));
  assert.match(j, /<span class="tk-key">&quot;name&quot;<\/span>: <span class="tk-str">&quot;m&quot;<\/span>/);
  assert.match(j, /<span class="tk-num">3<\/span>/);
  assert.match(j, /<span class="tk-lit">false<\/span>/);

  // An integer past 2^53 would come back as another number: such a .bim is coloured as stored.
  const big = '{"id":12345678901234567890}';
  assert.equal(plain(prettyModelText(big, "bim")), big);

  assert.equal(prettyModelText("a: b\n".repeat(PRETTY_MAX / 5 + 1), "yaml"), null);
});

test("Model's YAML sets an extensions block apart, line by line, and nothing after it", async () => {
  const { prettyModelText, extensionVendors } = await import("../../page/explore/pretty.js");
  const yaml = [
    "datasets:",
    "  - name: fct",
    "    fields:",
    "      - name: fare",
    "        datatype: Decimal",
    "        nonportable_extensions:",
    "          - vendor_name: POWER_BI",
    "            data: { formatString: '#,##0.00' }",
    "      - name: id",
    "    metrics:",
    "      - name: total",
    "custom_extensions:",
    "- vendor_name: POWER_BI",
    "  data: '{}'",
    "version: 0.2.0.dev0",
  ].join("\n");
  const lines = prettyModelText(yaml, "yaml").split("\n");
  const ext = lines.map(l => l.startsWith('<span class="tk-ext">'));
  assert.deepEqual(ext, [false, false, false, false, false, true, true, true, false, false, false, true, true, true, false]);
  assert.match(lines[6], /^<span class="tk-ext">.*<span class="tk-key">vendor_name<\/span>.*<\/span>$/, "its own colours inside");
  assert.deepEqual(extensionVendors(yaml), ["POWER_BI"]);
  assert.deepEqual(extensionVendors("datasets: []\n"), []);
});

test("Model's YAML sets apart an expression in a dialect other than Ossie SQL, its whole item", async () => {
  const { prettyModelText } = await import("../../page/explore/pretty.js");
  const yaml = [
    "metrics:",                              // 0
    "  - name: ytd",                         // 1
    "    expression:",                       // 2
    "      dialects:",                       // 3
    "        - dialect: DAX",                // 4  amber
    "          expression: |",               // 5  amber
    "            TOTALYTD([mw],",            // 6  amber
    "              'date'[date])",           // 7  amber
    "        - expression: SUM(mw)",         // 8  amber: its dialect comes after
    "          dialect: ANSI_SQL",           // 9  amber
    "        - dialect: OSSIE_SQL_2026",     // 10
    "          expression: SUM(mw)",         // 11
    "    datatype: Double",                  // 12
    "  - name: total",                       // 13
    "    expression:",                       // 14
    "      sql: SUM(mw)",                    // 15
    "    nonportable_extensions:",           // 16 amber
    "      - vendor_name: POWER_BI",         // 17 amber
    "version: 0.3.0.dev0",                   // 18
  ].join("\n");
  const html = prettyModelText(yaml, "yaml", { standard: STANDARD });
  const amber = html.split("\n").map((l, i) => (l.startsWith('<span class="tk-ext">') ? i : -1)).filter(i => i >= 0);
  assert.deepEqual(amber, [4, 5, 6, 7, 8, 9, 16, 17]);
  assert.doesNotMatch(html, /tk-bad/, "red only for a Fabric semantic view");
});

test("a Fabric semantic view's YAML shows in red what Fabric's Publish refuses, and why on hover", async () => {
  const { prettyModelText } = await import("../../page/explore/pretty.js");
  const yaml = [
    "# a.yaml",                                   // 0
    "version: 0.3.0.dev0",                        // 1  red: Publish reads 0.2.0.dev0
    "name: v",                                    // 2
    "datasets:",                                  // 3
    "  - name: fct",                              // 4
    "    source: mart.fct",                       // 5
    "    nonportable_extensions:",                // 6  red: 0.3's key
    "      - vendor_name: POWER_BI",              // 7  red
    "        data: { x: 1 }",                     // 8  red
    "    fields:",                                // 9
    "      - name: fct",                          // 10 a field's name: not a dataset's
    "  - name: q",                                // 11
    "    source: SELECT 1",                       // 12 red: not schema.table
    "relationships:",                             // 13
    "  - name: r",                                // 14
    "    description: d",                         // 15 red
    "    from: fct",                              // 16
    "    from_columns: [a, b]",                   // 17 red
    "    to_columns:",                            // 18 red
    "      - a",                                  // 19 red
    "      - b",                                  // 20 red
    "metrics:",                                   // 21
    "  - name: Total",                            // 22
    "    expression:",                            // 23
    "      dialects:",                            // 24
    "        - dialect: DAX",                     // 25 amber
    "          expression: SUM(x)",               // 26 amber
    "  - name: none",                             // 27
    "    expression: { dialects: [] }",           // 28 red
    "# b.yaml",                                   // 29
    "version: 0.2.0.dev0",                        // 30
    "name: v",                                    // 31
    "metrics:",                                   // 32
    "  - name: total",                            // 33 red: Total again, whatever its case
    "  - name: FCT",                              // 34 red: a dataset's name
  ].join("\n");
  // Two files, as a view of several shows them: each after its `# <file>` line.
  const all = yaml.split("\n");
  const a = all.slice(1, 29).join("\n"), b = all.slice(30).join("\n");
  const refused = publishRefusalLines([{ path: "a.yaml", text: a, offset: 1 }, { path: "b.yaml", text: b, offset: 30 }]);
  const lines = prettyModelText(yaml, "yaml", { refused, standard: STANDARD }).split("\n");
  const red = lines.map((l, i) => (l.startsWith('<span class="tk-bad"') ? i : -1)).filter(i => i >= 0);
  assert.deepEqual(red, [1, 6, 7, 8, 12, 15, 17, 18, 19, 20, 28, 33, 34]);
  assert.match(lines[1], /title="[^"]*0\.2\.0\.dev0/);
  assert.match(lines[33], /title="[^"]*total/i);
  const amber = lines.map((l, i) => (l.startsWith('<span class="tk-ext">') ? i : -1)).filter(i => i >= 0);
  assert.deepEqual(amber, [25, 26], "red wins over amber; DAX stays amber");
  const fine = "version: 0.2.0.dev0\nname: v\ndatasets:\n  - name: a\n    source: dbo.a\n";
  assert.equal(publishRefusalLines([{ path: "v.yaml", text: fine, offset: 0 }]).size, 0);
});

test("a dialect Publish knows no name for is red: Fabric refuses the view, even beside DAX", async () => {
  const { prettyModelText } = await import("../../page/explore/pretty.js");
  const yaml = [
    "version: 0.2.0.dev0",                    // 0
    "metrics:",                               // 1
    "  - name: m",                            // 2
    "    expression:",                        // 3
    "      dialects:",                        // 4
    "        - dialect: OSSIE_SQL_2026",      // 5 red
    "          expression: SUM(x)",           // 6
    "        - dialect: DAX",                 // 7 amber
    "          expression: SUM('t'[x])",      // 8 amber
    "        - dialect: ansi_sql",            // 9 amber: Publish leaves it out, with a warning
    "          expression: SUM(x)",           // 10 amber
  ].join("\n");
  const refused = publishRefusalLines([{ path: "v.yaml", text: yaml, offset: 0 }]);
  const lines = prettyModelText(yaml, "yaml", { refused, standard: STANDARD }).split("\n");
  const red = lines.map((l, i) => (l.startsWith('<span class="tk-bad"') ? i : -1)).filter(i => i >= 0);
  assert.deepEqual(red, [5]);
  assert.match(lines[5], /title="[^"]*OSSIE_SQL_2026/);
});

test("a profile shows no planning or rows scanned it doesn't carry", async () => {
  const { parseProfile } = await import("../../page/explore/profile.js");
  // One timed run, as a profile with no planning carries it: its time, and its operators' rows.
  const endpoint = parseProfile({ latency: 5.66, operator: [{ operator_name: "TOP", operator_timing: 5.66, operator_cardinality: 5000,
    children: [{ operator_name: "TABLE SCAN", operator_timing: 0, operator_cardinality: 100000, extra_info: { Table: "t" }, children: [] }] }] });
  assert.equal(endpoint.scanned, null);
  assert.equal(endpoint.planning, null);
  assert.equal(endpoint.rows, 5000);
  // DuckDB's, as app.js profileJson flattens 2.0's: both are there, as is a scan's 0.
  const duck = parseProfile({ latency: 0.036, planner: 0.0128, all_optimizers: 0.0032, physical_planner: 0.0005, cumulative_rows_scanned: 100000,
    operator: [{ operator_type: "TOP_N", operator_timing: 0.003, operator_cardinality: 5000,
      children: [{ operator_type: "TABLE_SCAN", operator_timing: 0.0096, operator_cardinality: 100000, operator_rows_scanned: 100000, children: [] }] }] });
  assert.equal(duck.scanned, 100000);
  assert.ok(duck.planning > 0);
  assert.equal(parseProfile({ planner: 0.001, operator: [{ operator_type: "TABLE_SCAN", operator_rows_scanned: 0, children: [] }] }).scanned, 0);
});

test("a profile's time is the clock's, not every thread's added up", async () => {
  const { parseProfile } = await import("../../page/explore/profile.js");
  // 3 s on 8 threads: the operators' times add up to 24 s.
  const p = parseProfile({ latency: 3, planner: 0.004, cumulative_rows_scanned: 0,
    operator: [{ operator_type: "HASH_GROUP_BY", operator_timing: 16, operator_cardinality: 293430,
      children: [{ operator_type: "TABLE_SCAN", operator_timing: 8, operator_cardinality: 591729858, operator_rows_scanned: 0, children: [] }] }] });
  assert.equal(p.total, 3000);
  assert.equal(Math.round(p.execution), 2996);
  assert.equal(Math.round(p.operators.reduce((s, o) => s + o.ms, 0)), 2996, "each operator its share of the execution");
  assert.deepEqual(p.operators.map(o => o.cpu), [8000, 16000], "and its threads' time kept");
  assert.equal(p.scanned, null, "a scan that passed rows on and says it read none: unknown");
});

test("an Ossie metric with no DAX here is left out, not the file refused, and named", async () => {
  const { bimOf } = await import("../../page/semantic.js");
  // A metric in another engine's dialect alone, beside a DAX one: dax-sql leaves it out and says so.
  const yaml = [
    "version: 0.3.0.dev0", "name: m", "datasets:", "  - name: sales", "    source: lake.dbo.sales", "    fields:",
    "      - name: qty", "        expression:", "          dialects:", "            - dialect: ANSI_SQL", "              expression: qty",
    "metrics:", "  - name: ly_month", "    expression:", "      dialects:", "        - dialect: SNOWFLAKE", "          expression: SUM(a)",
    "  - name: total", "    expression:", "      dialects:", "        - dialect: DAX", "          expression: SUM('sales'[qty])", "",
  ].join("\n");
  const bim = bimOf("m.ossie.yaml", yaml);
  assert.deepEqual(bim.skipped.map(s => s.name), ["ly_month"]);
  assert.ok(bim.model.tables.some(t => (t.measures ?? []).some(x => x.name === "total")), "the DAX metric is read");
  // Not a TMSL property: never written into a model Fabric is sent.
  assert.equal("skipped" in JSON.parse(JSON.stringify(bim)), false);
});

test("the sample query is a measure by a text column of a table that slices it, from dax-sql's contract (describe, dimensionsOf)", async () => {
  const { starterChart } = await import("../../page/semantic.js");
  const bim = { model: {
    tables: [
      { name: "fct", columns: [{ name: "k", dataType: "int64" }, { name: "amt", dataType: "double" }], measures: [{ name: "Total", expression: "SUM(fct[amt])" }] },
      { name: "hidden_dim", isHidden: true, columns: [{ name: "k", dataType: "int64" }, { name: "label", dataType: "string" }] },
      { name: "dim", columns: [{ name: "k", dataType: "int64" }, { name: "Region", dataType: "string" }] },
      { name: "apart", columns: [{ name: "x", dataType: "string" }] },
    ],
    relationships: [{ name: "r1", fromTable: "fct", fromColumn: "k", toTable: "hidden_dim", toColumn: "k" },
                    { name: "r2", fromTable: "fct", fromColumn: "k", toTable: "dim", toColumn: "k" }],
  } };
  const compiler = bundle.createCompiler(bundle.tmslToModel(bim));
  assert.deepEqual(starterChart(compiler), { measure: "Total", column: { table: "dim", name: "Region" } },
    "not a hidden table's, nor one the measure's filters don't reach");
  assert.equal(starterChart(bundle.createCompiler(bundle.tmslToModel({ model: { tables: [{ name: "t", columns: [{ name: "a", dataType: "string" }] }] } }))), null);
});

test("CREATE and DROP SEMANTIC VIEW are refused as dax-sql's entries say, and REFRESH is told apart", async () => {
  const { statement } = await import("../../page/semantic.js");
  await assert.rejects(statement("CREATE SEMANTIC VIEW ws.m_semanticmodel FROM 'x.bim'"), /not made or dropped in SQL/);
  // Open here or not: dax-sql gives the entry whether the view exists (dax-sql#36), and it is refused all the same.
  await assert.rejects(statement("DROP SEMANTIC VIEW ws.m_semanticmodel"), /not made or dropped in SQL/);
  // A REFRESH is not refused as one of those: of a model not open here, it says so.
  await assert.rejects(statement("REFRESH SEMANTIC VIEW onelake.ws.m_semanticmodel"), e => !/not made or dropped/.test(e.message));
});

test("Model's YAML highlights Ossie 0.3.0.dev0 nonportable_dialects entries just like dialects", async () => {
  const { prettyModelText } = await import("../../page/explore/pretty.js");
  const yaml = [
    "metrics:",                              // 0
    "  - name: ytd",                         // 1
    "    expression:",                       // 2
    "      nonportable_dialects:",           // 3
    "        - dialect: DAX",                // 4  amber
    "          expression: SUM('t'[x])",     // 5  amber
    "        - dialect: OSSIE_SQL_2026",     // 6
    "          expression: SUM(x)",          // 7
  ].join("\n");
  const html = prettyModelText(yaml, "yaml", { standard: STANDARD });
  const amber = html.split("\n").map((l, i) => (l.startsWith('<span class="tk-ext">') ? i : -1)).filter(i => i >= 0);
  assert.deepEqual(amber, [4, 5]);
});

test("lazy per-query factsCheck checks only touched tables, calls setFacts, and evicts per-table on snapshot move", async () => {
  const { defineView, dropView, statement, setTableNamer } = await import("../../page/semantic.js");
  setTableNamer(async list => list.map(x => `${x.workspaceName}.${x.itemName}.${x.schema}.${x.table}`));
  const bim = JSON.stringify({ model: {
    tables: [
      { name: "fct", columns: [{ name: "cust_id", dataType: "int64" }, { name: "prod_id", dataType: "int64" }, { name: "note", dataType: "string" }, { name: "amt", dataType: "double" }],
        measures: [{ name: "Total", expression: "SUM(fct[amt])" }],
        partitions: [{ mode: "directLake", source: { type: "entity", schemaName: "dbo", entityName: "fct", expressionSource: "lh" } }] },
      { name: "dim_cust", columns: [{ name: "cust_id", dataType: "int64" }, { name: "Region", dataType: "string" }],
        partitions: [{ mode: "directLake", source: { type: "entity", schemaName: "dbo", entityName: "dim_cust", expressionSource: "lh" } }] },
      { name: "dim_prod", columns: [{ name: "prod_id", dataType: "int64" }, { name: "Category", dataType: "string" }],
        partitions: [{ mode: "directLake", source: { type: "entity", schemaName: "dbo", entityName: "dim_prod", expressionSource: "lh" } }] },
    ],
    expressions: [{ name: "lh", kind: "m", expression: 'let Source = AzureStorage.DataLake("https://onelake.dfs.fabric.microsoft.com/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222") in Source' }],
    relationships: [
      { name: "r_cust", fromTable: "fct", fromColumn: "cust_id", toTable: "dim_cust", toColumn: "cust_id" },
      { name: "r_prod", fromTable: "fct", fromColumn: "prod_id", toTable: "dim_prod", toColumn: "prod_id" },
    ],
  } });
  // Direct Lake expression by GUIDs -> namer uses workspace/item from GUIDs; build explicit SQL names.
  setTableNamer(async list => list.map(x => `ws.lh.${x.schema}.${x.table}`));
  await defineView("lazy_m", "lazy_m.bim", bim, "replace", bundle, "ws");
  try {
    const snaps = { "ws.lh.dbo.fct": { snap: 1, rows: 1_000_000 }, "ws.lh.dbo.dim_cust": { snap: 1, rows: 500 }, "ws.lh.dbo.dim_prod": { snap: 1, rows: 200 } };
    const snapshots = async names => names.map(n => snaps[n] ?? null);
    const ran = [];
    const run = async sql => {
      ran.push(sql);
      // Answer every factsCheck boolean column as false (no orphans, no trailing spaces).
      const cols = [...sql.matchAll(/AS\s+"([^"]+)"/g)].map(m => m[1]);
      return { rows: [Object.fromEntries(cols.map(c => [c, false]))], fields: cols.map(name => ({ name })) };
    };

    // Metadata queries run zero checks.
    await statement("SHOW SEMANTIC METRICS IN ws.lazy_m_semanticmodel", bundle, { run, snapshots });
    assert.equal(ran.length, 0, "SHOW SEMANTIC METRICS skips orphanCheck");

    // Fact-only query touches only fct (0 relationships): zero checks run (never scans string columns!).
    await statement("SELECT AGG(Total) FROM ws.lazy_m_semanticmodel", bundle, { run, snapshots });
    assert.equal(ran.length, 0, "fact-only query runs zero orphan/string checks");

    // First query touching fct + dim_cust checks ONLY r_cust (no dim_prod, no 32764 string scans, no ROW_NUMBER sample).
    const qCust = "SELECT dim_cust.Region, AGG(Total) FROM ws.lazy_m_semanticmodel GROUP BY ALL";
    const s1 = await statement(qCust, bundle, { run, snapshots });
    assert.equal(ran.length, 1);
    assert.match(ran[0], /dim_cust/);
    assert.doesNotMatch(ran[0], /dim_prod/, "untouched dim_prod is not scanned");
    assert.doesNotMatch(ran[0], /32764|ROW_NUMBER/i, "no string-length scans or orphanSample ROW_NUMBER scans");
    assert.doesNotMatch(s1.compiled, /IS NULL/i, "no-orphan fact eliminates blank-row scaffolding");

    // Repeated query at same snapshot runs zero factsChecks.
    await statement(qCust, bundle, { run, snapshots });
    assert.equal(ran.length, 1);

    // Moving only dim_prod's snapshot leaves fct + dim_cust facts valid, so qCust runs zero checks.
    snaps["ws.lh.dbo.dim_prod"] = { snap: 2, rows: 200 };
    await statement(qCust, bundle, { run, snapshots });
    assert.equal(ran.length, 1, "unrelated table moving does not re-check fct+dim_cust");

    // Moving dim_cust's snapshot re-checks fct+dim_cust once, and REFRESH resets everything.
    snaps["ws.lh.dbo.dim_cust"] = { snap: 2, rows: 500 };
    await statement(qCust, bundle, { run, snapshots });
    assert.equal(ran.length, 2);
    await statement("REFRESH SEMANTIC VIEW ws.lazy_m_semanticmodel", bundle, { run, snapshots });
    await statement(qCust, bundle, { run, snapshots });
    assert.equal(ran.length, 3);
  } finally {
    dropView(["onelake", "ws", "lazy_m_semanticmodel"]);
  }
});

test("2-stage key probes push small dimension keys onto fact scans, skip huge/fact tables, and cache per snapshot", async () => {
  const { defineView, dropView, statement, compileExplore, setTableNamer } = await import("../../page/semantic.js");
  setTableNamer(async list => list.map(x => `ws.lh.${x.schema}.${x.table}`));
  const bim = JSON.stringify({ model: {
    tables: [
      { name: "fct", columns: [{ name: "cust_id", dataType: "int64" }, { name: "amt", dataType: "double" }],
        measures: [{ name: "Total", expression: "SUM(fct[amt])" }],
        partitions: [{ mode: "directLake", source: { type: "entity", schemaName: "dbo", entityName: "fct", expressionSource: "lh" } }] },
      { name: "dim_cust", columns: [{ name: "cust_id", dataType: "int64", isKey: true }, { name: "Region", dataType: "string" }],
        partitions: [{ mode: "directLake", source: { type: "entity", schemaName: "dbo", entityName: "dim_cust", expressionSource: "lh" } }] },
    ],
    expressions: [{ name: "lh", kind: "m", expression: 'let Source = AzureStorage.DataLake("https://onelake.dfs.fabric.microsoft.com/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222") in Source' }],
    relationships: [{ name: "r_cust", fromTable: "fct", fromColumn: "cust_id", toTable: "dim_cust", toColumn: "cust_id", relyOnReferentialIntegrity: true }],
  } });
  await defineView("probe_m", "probe_m.bim", bim, "replace", bundle, "ws");
  try {
    const snaps = { "ws.lh.dbo.fct": { snap: 1, rows: 5_000_000 }, "ws.lh.dbo.dim_cust": { snap: 1, rows: 1_000 } };
    const snapshots = async names => names.map(n => snaps[n] ?? null);
    let probeRuns = 0;
    let probeKeys = [10, 20];
    const run = async sql => {
      if (/FROM\s*\(.*\)\s*_p\s+LIMIT/i.test(sql)) {
        probeRuns++;
        return { rows: probeKeys.map(k => ({ k })), fields: [{ name: "k" }] };
      }
      const cols = [...sql.matchAll(/AS\s+"([^"]+)"/g)].map(m => m[1]);
      return { rows: [Object.fromEntries(cols.map(c => [c, false]))], fields: cols.map(name => ({ name })) };
    };

    const q = "SELECT AGG(Total) FROM ws.probe_m_semanticmodel WHERE dim_cust.Region = 'East'";
    const s1 = await statement(q, bundle, { run, snapshots });
    const firstProbes = probeRuns;
    assert.ok(firstProbes > 0, "dimension probe runs on first query");
    assert.match(s1.compiled, /IN\s*\(\s*10\s*,\s*20\s*\)/i, "probed keys pushed directly onto fact scan");

    // Repeated query uses cached probe without re-running it.
    await statement(q, bundle, { run, snapshots });
    assert.equal(probeRuns, firstProbes);

    // Explore compiler shares the same probe cache and pruned SQL.
    const ex = await compileExplore("ws.probe_m_semanticmodel", q, { run, snapshots });
    assert.match(ex, /IN\s*\(\s*10\s*,\s*20\s*\)/i);
    assert.equal(probeRuns, firstProbes);

    // Empty probe result rewrites semi-join to FALSE; moving snapshot invalidates cache.
    snaps["ws.lh.dbo.dim_cust"] = { snap: 2, rows: 1_000 };
    probeKeys = [];
    const sEmpty = await statement(q, bundle, { run, snapshots });
    const afterEmpty = probeRuns;
    assert.ok(afterEmpty > firstProbes, "moving snapshot invalidates probe cache");
    assert.match(sEmpty.compiled, /\bFALSE\b/i, "empty key probe short-circuits fact scan");

    // Dimension > 250k rows skips probing completely.
    snaps["ws.lh.dbo.dim_cust"] = { snap: 3, rows: 300_000 };
    const sLarge = await statement(q, bundle, { run, snapshots });
    assert.equal(probeRuns, afterEmpty, "tables > 250k rows are never probed");
    assert.doesNotMatch(sLarge.compiled, /\bFALSE\b/i);
  } finally {
    dropView(["onelake", "ws", "probe_m_semanticmodel"]);
  }
});

test("Ossie 0.3.0.dev0 structured TableSource, OSSIE_SQL_2026 functions, and opaque nonportable_dialects (dax-sql 0.4.0)", async () => {
  const { bimOf, lakehousesOf, defineView, dropView, statement, setTableNamer } = await import("../../page/semantic.js");
  const yaml = [
    "version: 0.3.0.dev0",
    "name: structured",
    "datasets:",
    "  - name: sales",
    "    source:",
    "      kind: table",
    "      identifier: [lake, dbo, sales]",
    "    fields:",
    "      - name: order_ts",
    "        datatype: DateTime",
    "        expression:",
    "          sql: order_ts",
    "      - name: amt",
    "        datatype: Float",
    "        expression:",
    "          sql: amt",
    "      - name: week_start",
    "        datatype: Date",
    "        expression:",
    "          sql: DATE_TRUNC('week', order_ts)",
    "      - name: iso_dow",
    "        datatype: Integer",
    "        expression:",
    "          sql: EXTRACT(DAYOFWEEK FROM order_ts)",
    "      - name: non_neg",
    "        datatype: Float",
    "        expression:",
    "          sql: GREATEST(amt, 0)",
    "    metrics:",
    "      - name: total_non_neg",
    "        expression:",
    "          sql: SUM(non_neg)",
    "      - name: opaque_sql",
    "        expression:",
    "          nonportable_dialects:",
    "            - dialect: OSSIE_SQL_2026",
    "              expression: SUM(amt)",
    "",
  ].join("\n");
  const bim = bimOf("structured.ossie.yaml", yaml);
  assert.deepEqual(lakehousesOf(bim, "ws"), [{ workspaceName: "ws", itemName: "lake" }]);
  assert.deepEqual(bim.skipped.map(s => s.name), ["opaque_sql"], "OSSIE_SQL_2026 in nonportable_dialects is opaque (apache/ossie#868)");

  setTableNamer(async list => list.map(x => `${x.workspaceName}.${x.itemName}.${x.schema}.${x.table}`));
  await defineView("structured_m", "structured.ossie.yaml", yaml, "replace", bundle, "ws");
  try {
    const res = await statement("SELECT sales.week_start, sales.iso_dow, AGG(total_non_neg) FROM ws.structured_m_semanticmodel GROUP BY ALL", bundle);
    assert.match(res.compiled, /ws\.lake\.dbo\.sales/i);
  } finally {
    dropView(["onelake", "ws", "structured_m_semanticmodel"]);
  }
});

test("rollup pass rolls up grand-total share from a single fact scan with tableRows and lazy orphanCheck (dax-sql 0.4.0)", async () => {
  const { defineView, dropView, statement, setTableNamer } = await import("../../page/semantic.js");
  setTableNamer(async list => list.map(x => `ws.lh.${x.schema}.${x.table}`));
  const bim = JSON.stringify({ model: {
    tables: [
      { name: "fct", columns: [{ name: "cust_id", dataType: "int64" }, { name: "amt", dataType: "double" }],
        measures: [
          { name: "Total", expression: "SUM(fct[amt])" },
          { name: "Share", expression: "DIVIDE([Total], CALCULATE([Total], ALL('dim_cust')))" },
        ],
        partitions: [{ mode: "directLake", source: { type: "entity", schemaName: "dbo", entityName: "fct", expressionSource: "lh" } }] },
      { name: "dim_cust", columns: [{ name: "cust_id", dataType: "int64", isKey: true }, { name: "Region", dataType: "string" }],
        partitions: [{ mode: "directLake", source: { type: "entity", schemaName: "dbo", entityName: "dim_cust", expressionSource: "lh" } }] },
    ],
    expressions: [{ name: "lh", kind: "m", expression: 'let Source = AzureStorage.DataLake("https://onelake.dfs.fabric.microsoft.com/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222") in Source' }],
    relationships: [{ name: "r_cust", fromTable: "fct", fromColumn: "cust_id", toTable: "dim_cust", toColumn: "cust_id" }],
  } });
  await defineView("rollup_m", "rollup_m.bim", bim, "replace", bundle, "ws");
  try {
    const snaps = { "ws.lh.dbo.fct": { snap: 1, rows: 1_000_000 }, "ws.lh.dbo.dim_cust": { snap: 1, rows: 500 } };
    const snapshots = async names => names.map(n => snaps[n] ?? null);
    let checks = 0;
    const run = async sql => {
      checks++;
      const cols = [...sql.matchAll(/AS\s+"([^"]+)"/g)].map(m => m[1]);
      return { rows: [Object.fromEntries(cols.map(c => [c, false]))], fields: cols.map(name => ({ name })) };
    };
    const q = "SELECT dim_cust.Region, AGG(Total) AS total, AGG(Share) AS share FROM ws.rollup_m_semanticmodel GROUP BY ALL";
    const s1 = await statement(q, bundle, { run, snapshots });
    assert.equal(checks, 1, "lazy orphanCheck runs once on cold query");
    assert.equal((s1.compiled.match(/ws\.lh\.dbo\.fct/gi) || []).length, 1, "fact table is scanned once; grand total rolls up from the grouped CTE");
    const s2 = await statement(q, bundle, { run, snapshots });
    assert.equal(checks, 1, "cached snapshot runs zero follow-up checks");
    assert.equal(s2.compiled, s1.compiled);
  } finally {
    dropView(["onelake", "ws", "rollup_m_semanticmodel"]);
  }
});
