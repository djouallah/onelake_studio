// =============================================================================
// benchmark.mjs — real-scale Contoso V2 Parquet benchmark for OneLake Studio
// =============================================================================
// Runs realistic SQL (AGG()) and Explore/Pivot queries end-to-end through OneLake
// Studio's real semantic layer (page/semantic.js + vendored dax-sql) and DuckDB
// (@duckdb/node-api) over SQLBI Contoso V2 Parquet (100k / 1m / 10m rows).
//
// Measures plain (no data-aware opts), cold (first query after REFRESH: tableMeta,
// lazy orphanCheck, 2-stage key probes), and warm (cached snapshot facts/probes),
// verifies exact result equality, and enforces hard prep/query timing caps so slow
// pre-query scans (e.g. wide-fact string scans) fail CI automatically.
//
// Usage:
//   node scripts/benchmark.mjs --parquet-dir <dir> [--size 1m]
//     [--max-query-ms 15000] [--max-prep-ms 3000] [--report <path.json>]
// =============================================================================
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { readdirSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { DuckDBInstance } = require("@duckdb/node-api");
const { PINS } = require("../core/vendored.js");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = join(ROOT, "vendor", "npm");
const loadVendor = (pkg, f) => import(pathToFileURL(join(VENDOR, pkg, f)).href);

// CLI arguments.
function parseArgs(argv) {
  const out = { parquetDir: null, size: "1m", maxQueryMs: 15_000, maxPrepMs: 3_000, report: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--parquet-dir") out.parquetDir = argv[++i];
    else if (a === "--size") out.size = argv[++i];
    else if (a === "--max-query-ms") out.maxQueryMs = Number(argv[++i]);
    else if (a === "--max-prep-ms") out.maxPrepMs = Number(argv[++i]);
    else if (a === "--report") out.report = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!out.parquetDir) throw new Error("Missing required --parquet-dir <dir>");
  return out;
}

const TABLES = ["sales", "product", "customer", "store", "date", "currencyexchange"];
const WS_GUID = "11111111-1111-1111-1111-111111111111";
const LH_GUID = "22222222-2222-2222-2222-222222222222";
const WIDE_STRING_COLS = 40;

function findTable(dir, name) {
  const entries = readdirSync(dir).sort();
  for (const e of entries) {
    const p = join(dir, e);
    const st = statSync(p);
    if (st.isFile() && e.toLowerCase() === `${name}.parquet`) return p;
    if (st.isDirectory() && e.toLowerCase() === name) return p;
  }
  for (const e of entries) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) {
      const hit = findTable(p, name);
      if (hit) return hit;
    }
  }
  return null;
}

const sqlStr = s => `'${String(s).replace(/'/g, "''")}'`;

// Contoso V2 Direct Lake TMSL (relyOnReferentialIntegrity: false, matching real Fabric
// Direct Lake models so lazy orphanCheck and blank-row handling are actually exercised).
// Includes 40 extra string columns on Sales to catch wide-fact string-scan regressions.
function contosoBim() {
  const dlPart = entityName => [{ mode: "directLake", source: { type: "entity", schemaName: "dbo", entityName, expressionSource: "lh" } }];
  const extraStringCols = Array.from({ length: WIDE_STRING_COLS }, (_, i) => ({
    name: `wide_str_${i + 1}`, dataType: "string", sourceColumn: `wide_str_${i + 1}`,
  }));
  return JSON.stringify({
    model: {
      expressions: [{
        name: "lh", kind: "m",
        expression: `let Source = AzureStorage.DataLake("https://onelake.dfs.fabric.microsoft.com/${WS_GUID}/${LH_GUID}") in Source`,
      }],
      tables: [
        {
          name: "Sales",
          partitions: dlPart("sales"),
          columns: [
            { name: "OrderKey", dataType: "int64", sourceColumn: "OrderKey" },
            { name: "LineNumber", dataType: "int64", sourceColumn: "LineNumber" },
            { name: "OrderDate", dataType: "dateTime", sourceColumn: "OrderDate" },
            { name: "DeliveryDate", dataType: "dateTime", sourceColumn: "DeliveryDate" },
            { name: "CustomerKey", dataType: "int64", sourceColumn: "CustomerKey" },
            { name: "StoreKey", dataType: "int64", sourceColumn: "StoreKey" },
            { name: "ProductKey", dataType: "int64", sourceColumn: "ProductKey" },
            { name: "Quantity", dataType: "int64", sourceColumn: "Quantity" },
            { name: "UnitPrice", dataType: "double", sourceColumn: "UnitPrice" },
            { name: "NetPrice", dataType: "double", sourceColumn: "NetPrice" },
            { name: "UnitCost", dataType: "double", sourceColumn: "UnitCost" },
            { name: "CurrencyCode", dataType: "string", sourceColumn: "CurrencyCode" },
            { name: "ExchangeRate", dataType: "double", sourceColumn: "ExchangeRate" },
            ...extraStringCols,
          ],
          measures: [
            { name: "Sales Amount", expression: "SUMX('Sales', 'Sales'[Quantity] * 'Sales'[NetPrice])" },
            { name: "Total Cost", expression: "SUMX('Sales', 'Sales'[Quantity] * 'Sales'[UnitCost])" },
            { name: "Margin", expression: "[Sales Amount] - [Total Cost]" },
            { name: "Margin %", expression: "DIVIDE([Margin], [Sales Amount])" },
            { name: "Total Quantity", expression: "SUM('Sales'[Quantity])" },
            { name: "Orders", expression: "DISTINCTCOUNT('Sales'[OrderKey])" },
            { name: "Active Customers", expression: "DISTINCTCOUNT('Sales'[CustomerKey])" },
            { name: "Avg Order Value", expression: "DIVIDE([Sales Amount], [Orders])" },
            { name: "Sales YTD", expression: "CALCULATE([Sales Amount], DATESYTD('Date'[Date]))" },
            { name: "Sales PY", expression: "CALCULATE([Sales Amount], SAMEPERIODLASTYEAR('Date'[Date]))" },
            { name: "Sales YoY", expression: "VAR cur = [Sales Amount] VAR py = [Sales PY] RETURN IF(NOT ISBLANK(cur) && NOT ISBLANK(py), cur - py)" },
            { name: "Sales YoY %", expression: "DIVIDE([Sales YoY], [Sales PY])" },
            { name: "Sales MAT", expression: "CALCULATE([Sales Amount], DATESINPERIOD('Date'[Date], MAX('Date'[Date]), -1, YEAR))" },
            { name: "Sales Delivered", expression: "CALCULATE([Sales Amount], USERELATIONSHIP('Sales'[DeliveryDate], 'Date'[Date]))" },
            { name: "Sales in USD", expression: "SUMX('Sales', 'Sales'[Quantity] * 'Sales'[NetPrice] * 'Sales'[ExchangeRate])" },
            { name: "Open Orders", expression: "VAR d = MAX('Date'[Date]) RETURN CALCULATE(DISTINCTCOUNT('Sales'[OrderKey]), REMOVEFILTERS('Date'), 'Sales'[OrderDate] <= d, 'Sales'[DeliveryDate] > d)" },
            { name: "New Customers", expression: "VAR cur = VALUES('Sales'[CustomerKey]) VAR prev = CALCULATETABLE(VALUES('Sales'[CustomerKey]), FILTER(ALL('Date'[Date]), 'Date'[Date] < MIN('Date'[Date]))) RETURN COUNTROWS(EXCEPT(cur, prev))" },
            { name: "Returning Customers", expression: "VAR cur = VALUES('Sales'[CustomerKey]) VAR prev = CALCULATETABLE(VALUES('Sales'[CustomerKey]), FILTER(ALL('Date'[Date]), 'Date'[Date] < MIN('Date'[Date]))) RETURN COUNTROWS(INTERSECT(cur, prev))" },
          ],
        },
        {
          name: "Product",
          partitions: dlPart("product"),
          columns: [
            { name: "ProductKey", dataType: "int64", sourceColumn: "ProductKey", isKey: true },
            { name: "ProductCode", dataType: "string", sourceColumn: "ProductCode" },
            { name: "ProductName", dataType: "string", sourceColumn: "ProductName" },
            { name: "Manufacturer", dataType: "string", sourceColumn: "Manufacturer" },
            { name: "Brand", dataType: "string", sourceColumn: "Brand" },
            { name: "Color", dataType: "string", sourceColumn: "Color" },
            { name: "WeightUnit", dataType: "string", sourceColumn: "WeightUnit" },
            { name: "Weight", dataType: "double", sourceColumn: "Weight" },
            { name: "Cost", dataType: "double", sourceColumn: "Cost" },
            { name: "Price", dataType: "double", sourceColumn: "Price" },
            { name: "CategoryKey", dataType: "int64", sourceColumn: "CategoryKey" },
            { name: "CategoryName", dataType: "string", sourceColumn: "CategoryName" },
            { name: "SubCategoryKey", dataType: "int64", sourceColumn: "SubCategoryKey" },
            { name: "SubCategoryName", dataType: "string", sourceColumn: "SubCategoryName" },
          ],
        },
        {
          name: "Customer",
          partitions: dlPart("customer"),
          columns: [
            { name: "CustomerKey", dataType: "int64", sourceColumn: "CustomerKey", isKey: true },
            { name: "GeoAreaKey", dataType: "int64", sourceColumn: "GeoAreaKey" },
            { name: "Continent", dataType: "string", sourceColumn: "Continent" },
            { name: "Gender", dataType: "string", sourceColumn: "Gender" },
            { name: "GivenName", dataType: "string", sourceColumn: "GivenName" },
            { name: "Surname", dataType: "string", sourceColumn: "Surname" },
            { name: "City", dataType: "string", sourceColumn: "City" },
            { name: "State", dataType: "string", sourceColumn: "State" },
            { name: "StateFull", dataType: "string", sourceColumn: "StateFull" },
            { name: "Country", dataType: "string", sourceColumn: "Country" },
            { name: "CountryFull", dataType: "string", sourceColumn: "CountryFull" },
            { name: "Age", dataType: "int64", sourceColumn: "Age" },
            { name: "Occupation", dataType: "string", sourceColumn: "Occupation" },
            { name: "Company", dataType: "string", sourceColumn: "Company" },
          ],
        },
        {
          name: "Store",
          partitions: dlPart("store"),
          columns: [
            { name: "StoreKey", dataType: "int64", sourceColumn: "StoreKey", isKey: true },
            { name: "StoreCode", dataType: "int64", sourceColumn: "StoreCode" },
            { name: "CountryCode", dataType: "string", sourceColumn: "CountryCode" },
            { name: "CountryName", dataType: "string", sourceColumn: "CountryName" },
            { name: "State", dataType: "string", sourceColumn: "State" },
            { name: "OpenDate", dataType: "dateTime", sourceColumn: "OpenDate" },
            { name: "CloseDate", dataType: "dateTime", sourceColumn: "CloseDate" },
            { name: "Description", dataType: "string", sourceColumn: "Description" },
            { name: "SquareMeters", dataType: "int64", sourceColumn: "SquareMeters" },
            { name: "Status", dataType: "string", sourceColumn: "Status" },
          ],
        },
        {
          name: "Date",
          dataCategory: "Time",
          partitions: dlPart("date"),
          columns: [
            { name: "Date", dataType: "dateTime", sourceColumn: "Date", isKey: true },
            { name: "DateKey", dataType: "string", sourceColumn: "DateKey" },
            { name: "Year", dataType: "int64", sourceColumn: "Year" },
            { name: "YearQuarter", dataType: "string", sourceColumn: "YearQuarter" },
            { name: "YearQuarterNumber", dataType: "int64", sourceColumn: "YearQuarterNumber" },
            { name: "Quarter", dataType: "string", sourceColumn: "Quarter" },
            { name: "YearMonth", dataType: "string", sourceColumn: "YearMonth" },
            { name: "YearMonthShort", dataType: "string", sourceColumn: "YearMonthShort" },
            { name: "YearMonthNumber", dataType: "int64", sourceColumn: "YearMonthNumber" },
            { name: "Month", dataType: "string", sourceColumn: "Month" },
            { name: "MonthShort", dataType: "string", sourceColumn: "MonthShort" },
            { name: "MonthNumber", dataType: "int64", sourceColumn: "MonthNumber" },
            { name: "DayofWeek", dataType: "string", sourceColumn: "DayofWeek" },
            { name: "DayofWeekShort", dataType: "string", sourceColumn: "DayofWeekShort" },
            { name: "DayofWeekNumber", dataType: "int64", sourceColumn: "DayofWeekNumber" },
            { name: "WorkingDay", dataType: "int64", sourceColumn: "WorkingDay" },
            { name: "WorkingDayNumber", dataType: "int64", sourceColumn: "WorkingDayNumber" },
          ],
        },
        {
          name: "CurrencyExchange",
          partitions: dlPart("currencyexchange"),
          columns: [
            { name: "Date", dataType: "dateTime", sourceColumn: "Date" },
            { name: "FromCurrency", dataType: "string", sourceColumn: "FromCurrency" },
            { name: "ToCurrency", dataType: "string", sourceColumn: "ToCurrency" },
            { name: "Exchange", dataType: "double", sourceColumn: "Exchange" },
          ],
        },
      ],
      relationships: [
        { name: "Sales_Product", fromTable: "Sales", fromColumn: "ProductKey", toTable: "Product", toColumn: "ProductKey" },
        { name: "Sales_Customer", fromTable: "Sales", fromColumn: "CustomerKey", toTable: "Customer", toColumn: "CustomerKey" },
        { name: "Sales_Store", fromTable: "Sales", fromColumn: "StoreKey", toTable: "Store", toColumn: "StoreKey" },
        { name: "Sales_OrderDate", fromTable: "Sales", fromColumn: "OrderDate", toTable: "Date", toColumn: "Date" },
        { name: "Sales_DeliveryDate", fromTable: "Sales", fromColumn: "DeliveryDate", toTable: "Date", toColumn: "Date", isActive: false },
      ],
    },
  });
}

const M = "bench.contoso_semanticmodel";
const BENCH_QUERIES = [
  // Metadata (must run 0 prep queries)
  { id: "01_show_metrics", group: "metadata", zeroPrep: true, sql: `SHOW SEMANTIC METRICS IN ${M}` },
  { id: "02_describe", group: "metadata", zeroPrep: true, sql: `DESCRIBE ${M}` },
  // Fact-only KPI cards on 40-string-column wide fact table (must run 0 prep queries!)
  { id: "03_fact_total_qty", group: "fact-only", zeroPrep: true, sql: `SELECT AGG("Total Quantity") AS qty FROM ${M}` },
  { id: "04_fact_kpis", group: "fact-only", zeroPrep: true, sql: `SELECT AGG("Sales Amount") AS sales, AGG("Total Cost") AS cost, AGG("Margin %") AS margin_pct, AGG("Orders") AS orders FROM ${M}` },
  // Dimension slicing (triggers lazy single-relationship orphanCheck on cold)
  { id: "05_by_year", group: "slice", sql: `SELECT "Date"."Year", AGG("Sales Amount") AS sales, AGG("Total Quantity") AS qty FROM ${M} GROUP BY ALL ORDER BY 1` },
  { id: "06_by_brand", group: "slice", sql: `SELECT Product.Brand, AGG("Sales Amount") AS sales, AGG("Margin %") AS margin_pct FROM ${M} GROUP BY ALL ORDER BY 2 DESC` },
  { id: "07_by_category_year", group: "slice", sql: `SELECT "Date"."Year", Product.CategoryName, AGG("Sales Amount") AS sales FROM ${M} GROUP BY ALL ORDER BY 1, 2` },
  { id: "08_by_customer_continent", group: "slice", sql: `SELECT Customer.Continent, AGG("Sales Amount") AS sales, AGG("Active Customers") AS customers FROM ${M} GROUP BY ALL ORDER BY 2 DESC` },
  { id: "09_by_store_country", group: "slice", sql: `SELECT Store.CountryName, AGG("Sales Amount") AS sales, AGG("Orders") AS orders FROM ${M} GROUP BY ALL ORDER BY 2 DESC` },
  // Selective dimension filters (exercises 2-stage key probes)
  { id: "10_filter_color_red", group: "probe", sql: `SELECT "Date"."Year", AGG("Sales Amount") AS sales FROM ${M} WHERE Product.Color = 'Red' GROUP BY ALL ORDER BY 1` },
  { id: "11_filter_brand_year", group: "probe", sql: `SELECT Product.CategoryName, AGG("Sales Amount") AS sales, AGG("Margin") AS margin FROM ${M} WHERE Product.Brand = 'Contoso' AND "Date"."Year" = 2019 GROUP BY ALL ORDER BY 2 DESC` },
  { id: "12_filter_empty_year", group: "probe-empty", sql: `SELECT Product.Brand, AGG("Sales Amount") AS sales FROM ${M} WHERE "Date"."Year" = 1999 GROUP BY ALL ORDER BY 1` },
  { id: "13_filter_customer_country", group: "probe-range", sql: `SELECT Product.CategoryName, AGG("Sales Amount") AS sales FROM ${M} WHERE Customer.CountryFull = 'Australia' GROUP BY ALL ORDER BY 2 DESC` },
  { id: "14_filter_store_online", group: "probe", sql: `SELECT "Date"."Year", AGG("Sales Amount") AS sales FROM ${M} WHERE Store.CountryName = 'Online' GROUP BY ALL ORDER BY 1` },
  // Time intelligence & inactive relationship
  { id: "15_yoy_by_year", group: "time-intel", sql: `SELECT "Date"."Year", AGG("Sales Amount") AS sales, AGG("Sales PY") AS py, AGG("Sales YoY %") AS yoy_pct FROM ${M} GROUP BY ALL ORDER BY 1` },
  { id: "16_ytd_2019", group: "time-intel", sql: `SELECT "Date"."YearMonthNumber", "Date"."YearMonthShort", AGG("Sales Amount") AS sales, AGG("Sales YTD") AS ytd FROM ${M} WHERE "Date"."Year" = 2019 GROUP BY ALL ORDER BY 1` },
  { id: "17_mat_2019", group: "time-intel", sql: `SELECT "Date"."YearMonthNumber", AGG("Sales MAT") AS mat FROM ${M} WHERE "Date"."Year" = 2019 GROUP BY ALL ORDER BY 1` },
  { id: "18_delivered_userel", group: "time-intel", sql: `SELECT "Date"."Year", AGG("Sales Amount") AS ordered, AGG("Sales Delivered") AS delivered FROM ${M} GROUP BY ALL ORDER BY 1` },
  // Semi-additive / distinct count & Explore/Pivot path
  { id: "19_new_returning_cust", group: "distinct", sql: `SELECT "Date"."Year", AGG("Active Customers") AS active, AGG("New Customers") AS new_cust, AGG("Returning Customers") AS ret_cust FROM ${M} GROUP BY ALL ORDER BY 1` },
  { id: "20_explore_pivot", group: "explore", explore: true, sql: `SELECT Product.Brand AS "Brand", AGG("Sales Amount") AS "Sales Amount", AGG("Orders") AS "Orders" FROM ${M} WHERE "Date"."Year" = 2019 GROUP BY ALL ORDER BY 2 DESC LIMIT 1000` },
];

function normVal(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (typeof v === "number") return Number.isFinite(v) ? Number(v.toPrecision(9)) : String(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v);
}

function hashRows(rows, fields, ordered) {
  const names = fields.map(f => f.name);
  const encoded = rows.map(r => JSON.stringify(names.map(n => normVal(r[n]))));
  if (!ordered) encoded.sort();
  return createHash("sha1").update(encoded.join("\n")).digest("hex").slice(0, 12);
}

async function runSql(conn, sql) {
  const reader = await conn.runAndReadAll(sql);
  const cols = reader.deduplicatedColumnNames();
  const rows = reader.getRowObjectsJson();
  return { fields: cols.map(name => ({ name })), rows };
}

function pct(values, p) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const [c, t, o, m, d, y, semantic] = await Promise.all([
    loadVendor(PINS.daxSql, "src/index.js"),
    loadVendor(PINS.daxSql, "formats/tmsl.js"),
    loadVendor(PINS.daxSql, "formats/ossie.js"),
    loadVendor(PINS.daxSql, "formats/model.js"),
    loadVendor(PINS.daxSql, "formats/tmdl.js"),
    loadVendor(PINS.yaml, "+esm.js"),
    import("../page/semantic.js"),
  ]);
  const bundle = semantic.compilerBundle(c, t, o, m, d, y);
  semantic.useModules(bundle);

  // Locate Contoso V2 Parquet files.
  const paths = {};
  for (const name of TABLES) {
    const found = findTable(args.parquetDir, name);
    if (!found) throw new Error(`Could not find Parquet table '${name}' under ${args.parquetDir}`);
    paths[name] = found;
  }

  // Boot DuckDB with OneLake Studio's 4-part nested schema layout: onelake.bench.contoso.dbo.<table>.
  const inst = await DuckDBInstance.create(":memory:");
  const conn = await inst.connect();
  await conn.run("ATTACH ':memory:' AS onelake");
  await conn.run("USE onelake");
  await conn.run("CREATE SCHEMA onelake.bench");
  await conn.run("CREATE SCHEMA onelake.bench.contoso");
  await conn.run("CREATE SCHEMA onelake.bench.contoso.dbo");

  const metaBySql = new Map();
  for (const name of TABLES) {
    const p = paths[name].replace(/\\/g, "/");
    const spec = statSync(paths[name]).isDirectory() ? `${p}/*.parquet` : p;
    const extra = name === "sales"
      ? `, ${Array.from({ length: WIDE_STRING_COLS }, (_, i) => `CurrencyCode AS wide_str_${i + 1}`).join(", ")}`
      : "";
    await conn.run(`CREATE VIEW onelake.bench.contoso.dbo.${name} AS SELECT *${extra} FROM read_parquet(${sqlStr(spec)})`);
    const cnt = await runSql(conn, `SELECT count(*)::BIGINT AS n FROM onelake.bench.contoso.dbo.${name}`);
    metaBySql.set(`bench.contoso.dbo.${name}`, { snap: 1, rows: Number(cnt.rows[0].n) });
  }

  semantic.setTableNamer(async list => list.map(x => `bench.contoso.${x.schema}.${x.table}`));
  await semantic.defineView("contoso", "contoso.bim", contosoBim(), "replace", bundle, "bench");

  const snapshots = async names => names.map(n => metaBySql.get(String(n).toLowerCase()) ?? null);

  async function runOne(q, mode) {
    const ordered = /\bORDER\s+BY\b/i.test(q.sql);
    let prepQueries = 0;
    const runPrep = async sql => { prepQueries++; return runSql(conn, sql); };
    const t0 = performance.now();
    let compiledSql;
    if (mode === "plain") {
      if (q.explore) compiledSql = await semantic.compileExplore(M, q.sql);
      else compiledSql = (await semantic.statement(q.sql, bundle)).sql;
    } else {
      if (q.explore) compiledSql = await semantic.compileExplore(M, q.sql, { run: runPrep, snapshots });
      else compiledSql = (await semantic.statement(q.sql, bundle, { run: runPrep, snapshots })).sql;
    }
    const tPrep = performance.now();
    const res = await runSql(conn, compiledSql);
    const tEnd = performance.now();
    return {
      prepMs: Math.round(tPrep - t0),
      execMs: Math.round(tEnd - tPrep),
      totalMs: Math.round(tEnd - t0),
      prepQueries,
      rows: res.rows.length,
      hash: hashRows(res.rows, res.fields, ordered),
    };
  }

  // 1. Plain baseline (no data-aware opts).
  const plain = [];
  for (const q of BENCH_QUERIES) plain.push({ id: q.id, ...await runOne(q, "plain") });

  // 2. Cold (REFRESH before the suite so the first query touching each relationship/probe runs cold).
  await semantic.statement(`REFRESH SEMANTIC VIEW ${M}`, bundle);
  const cold = [];
  for (const q of BENCH_QUERIES) cold.push({ id: q.id, ...await runOne(q, "probed") });

  // 3. Warm (same snapshot: cached orphan checks, tableRows, and key probes).
  const warm = [];
  for (const q of BENCH_QUERIES) warm.push({ id: q.id, ...await runOne(q, "probed") });

  conn.closeSync();
  inst.closeSync();

  // Evaluate budgets & exactness.
  const failures = [];
  const rows = BENCH_QUERIES.map((q, i) => {
    const p = plain[i], c1 = cold[i], w = warm[i];
    const match = p.hash === c1.hash && p.hash === w.hash;
    if (!match) failures.push(`${q.id}: result hash mismatch (plain=${p.hash}, cold=${c1.hash}, warm=${w.hash})`);
    if (q.zeroPrep && (c1.prepQueries > 0 || w.prepQueries > 0)) {
      failures.push(`${q.id}: expected 0 prep queries, got cold=${c1.prepQueries}, warm=${w.prepQueries}`);
    }
    if (c1.prepMs > args.maxPrepMs) failures.push(`${q.id}: cold prep ${c1.prepMs}ms > budget ${args.maxPrepMs}ms`);
    if (c1.totalMs > args.maxQueryMs) failures.push(`${q.id}: cold total ${c1.totalMs}ms > budget ${args.maxQueryMs}ms`);
    if (w.totalMs > args.maxQueryMs) failures.push(`${q.id}: warm total ${w.totalMs}ms > budget ${args.maxQueryMs}ms`);
    return { id: q.id, group: q.group, plain: p, cold: c1, warm: w, match };
  });

  const sum = xs => xs.reduce((a, b) => a + b, 0);
  const plainTotals = rows.map(r => r.plain.totalMs);
  const coldTotals = rows.map(r => r.cold.totalMs);
  const warmTotals = rows.map(r => r.warm.totalMs);
  const salesRows = metaBySql.get("bench.contoso.dbo.sales")?.rows ?? 0;

  const lines = [
    `### OneLake Studio Contoso V2 (${args.size}, ${salesRows.toLocaleString("en")} Sales rows + ${WIDE_STRING_COLS} wide string cols)`,
    "",
    `| Metric | Plain | Cold (probed) | Warm (cached) |`,
    `|---|---:|---:|---:|`,
    `| Total (ms) | ${sum(plainTotals)} | ${sum(coldTotals)} | ${sum(warmTotals)} |`,
    `| Median (ms) | ${pct(plainTotals, 0.5)} | ${pct(coldTotals, 0.5)} | ${pct(warmTotals, 0.5)} |`,
    `| P95 (ms) | ${pct(plainTotals, 0.95)} | ${pct(coldTotals, 0.95)} | ${pct(warmTotals, 0.95)} |`,
    `| Max (ms) | ${Math.max(...plainTotals)} | ${Math.max(...coldTotals)} | ${Math.max(...warmTotals)} |`,
    "",
    `| Query | Group | Plain ms | Cold prep (q) | Cold exec | Cold total | Warm total | Rows | Match |`,
    `|---|---|---:|---:|---:|---:|---:|---:|:---:|`,
    ...rows.map(r =>
      `| ${r.id} | ${r.group} | ${r.plain.totalMs} | ${r.cold.prepMs} (${r.cold.prepQueries}) | ${r.cold.execMs} | ${r.cold.totalMs} | ${r.warm.totalMs} | ${r.warm.rows} | ${r.match ? "ok" : "FAIL"} |`),
    "",
    `Budgets: \`max-query-ms=${args.maxQueryMs}\`, \`max-prep-ms=${args.maxPrepMs}\`. Failures: **${failures.length}**.`,
  ];
  const md = lines.join("\n");
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  if (args.report) {
    writeFileSync(args.report, JSON.stringify({
      size: args.size, salesRows, budgets: { maxQueryMs: args.maxQueryMs, maxPrepMs: args.maxPrepMs },
      summary: { plainTotalMs: sum(plainTotals), coldTotalMs: sum(coldTotals), warmTotalMs: sum(warmTotals) },
      failures, queries: rows,
    }, null, 2));
  }
  if (failures.length) {
    console.error("\nBenchmark budget/correctness failures:\n- " + failures.join("\n- "));
    process.exit(1);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
