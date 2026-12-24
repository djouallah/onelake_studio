// logfile.js: what the engine ran, in a SQLite file of its own, with no DuckDB near it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createLogFile, logFileOf } = require("../../core/logfile.js");
const { catalogFileOf } = require("../../core/onelake/catalogfile.js");

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "onelake-log-"));
  const opened = [];
  const open = (more = {}) => {
    const f = createLogFile({ file: join(dir, "logs.sqlite"), ...more });
    opened.push(f);
    return f;
  };
  t.after(async () => {
    for (const f of opened) f.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return { dir, open, file: join(dir, "logs.sqlite") };
}
const row = (at, sql = "SELECT 1") => ({ at, window: "w", sql, ms: 7, status: "ok", error: null, conn: "c" });

test("what the engine ran is kept, newest first, and outlives the process", async t => {
  const { open } = await setup(t);
  const one = open();
  one.add([row(1, "first"), row(2, "second")]);
  one.add([]);
  one.close();
  const rows = open().read(10);
  assert.deepEqual(rows.map(r => [r.ts, r.win, r.sql, r.ms, r.status, r.error]),
    [[2, "w", "second", 7, "ok", null], [1, "w", "first", 7, "ok", null]]);
  assert.equal(open().read(1).length, 1);
});

test("two servers share one log: the query engine's and the background engine's, each seeing both", async t => {
  const { open } = await setup(t);
  const queries = open(), background = open();
  queries.add([row(1, "a query")]);
  background.add([row(2, "/* OneLake Studio keeps this table on this machine */ a column")]);
  queries.add([row(3, "another query")]);
  assert.deepEqual(queries.read(10).map(r => r.ts), [3, 2, 1]);
  assert.deepEqual(background.read(10).map(r => r.ts), [3, 2, 1]);
});

test("thousands of setup statements after the last query don't hide it", async t => {
  const { open } = await setup(t);
  const f = open();
  f.add([row(1, "SELECT 'the query'")]);
  f.add(Array.from({ length: 50 }, (_, i) => row(2 + i, `CREATE SCHEMA IF NOT EXISTS "s${i}"`)));
  f.add([row(60, "\n  DROP VIEW v"), row(61, "createdat_report")]);
  const rows = f.read(10);
  assert.deepEqual(rows.filter(r => !/^\s*(create|drop)\b/i.test(r.sql)).map(r => r.ts), [61, 1]);
  assert.equal(rows.length, 12, "ten of the setup, newest first");
  assert.equal(rows[0].ts, 61);
});

test("past its limit the oldest go, down to half", async t => {
  const { open } = await setup(t);
  const f = open();
  f.add(Array.from({ length: 100 }, (_, i) => row(i, "x".repeat(100))));
  f.trim(100_000);
  assert.equal(f.read(1000).length, 100, "under the limit, nothing goes");
  f.trim(5000);
  const kept = f.read(1000);
  assert.equal(kept.length, 25);
  assert.equal(kept[0].ts, 99);
  assert.equal(kept[24].ts, 75);
});

test("a file that isn't a database is set aside, and started again", async t => {
  const { open, file } = await setup(t);
  await writeFile(file, "not a database, and not going to be one");
  const said = [];
  const f = open({ log: l => said.push(l) });
  f.add([row(1)]);
  assert.equal(f.read(1).length, 1);
  assert.equal(readFileSync(`${file}.bad`, "utf8"), "not a database, and not going to be one");
  assert.match(said.join(), /set aside/);
  assert.ok(existsSync(file));
});

test("its file is the account's, and is not the catalog", () => {
  assert.equal(logFileOf("d", "me"), logFileOf("d", "me"));
  assert.notEqual(logFileOf("d", "me"), logFileOf("d", "you"));
  assert.notEqual(logFileOf("d", "me"), catalogFileOf("d", "me"));
  assert.match(logFileOf("d", "me"), /logs-[0-9a-f]{16}\.sqlite$/);
});

test("a database that died is said once it shows, and nothing else is taken for it", async () => {
  const { createLogKeeper } = require("../../core/engine/enginelog.js");
  const said = [], fatal = [];
  let error = new Error("IO Error: a hiccup");
  const keeper = createLogKeeper({ engine: { readLog: async () => { throw error; } }, logs: {}, maxBytes: 1, log: l => said.push(l), onFatal: m => fatal.push(m) });
  await keeper.flush().catch(() => {});
  assert.equal(fatal.length, 0, "a failure costs only that turn");
  error = new Error('FATAL Error: Failed: database has been invalidated because of a previous fatal error.');
  await keeper.flush().catch(() => {});
  assert.equal(fatal.length, 1);
  assert.ok(said.some(l => /the log could not be kept: FATAL/.test(l)));
});

test("a semantic model's query is logged as written and as compiled, apart again in Logs", async () => {
  const { sourceOf, isSetup } = require("../../core/engine/enginelog.js");
  const { withSource, compileModelSql } = await import("../../page/explore/query.js");
  // The Pivot's queries go the same way; SQL with no model in it runs as written.
  const compiler = { compileStatement: t => ({ sql: t.includes("semanticmodel") ? "SELECT 1" : t }) };
  assert.equal(sourceOf(compileModelSql(compiler, 'SELECT AGG("m") FROM ws.m_semanticmodel')).source, 'SELECT AGG("m") FROM ws.m_semanticmodel');
  assert.equal(compileModelSql(compiler, "SELECT 2"), "SELECT 2");
  const asked = 'SELECT d.r, AGG("a */ b") /* nested /* */ FROM ws.m_semanticmodel -- \\*/ x\nGROUP BY ALL;';
  const compiled = "SELECT r, sum(a) FROM ws.lh.dbo.f GROUP BY ALL";
  const ran = withSource(asked, compiled);
  assert.deepEqual(sourceOf(ran), { source: asked.replace(/;$/, ""), sql: compiled });
  assert.deepEqual(sourceOf(`SUMMARIZE ${ran}`), { source: asked.replace(/;$/, ""), sql: `SUMMARIZE ${compiled}` });
  assert.equal(isSetup(ran), false);
  assert.deepEqual(sourceOf("SELECT 1 /* a comment */"), { source: null, sql: "SELECT 1 /* a comment */" });
  // What runs is one comment and the compiled SQL: nothing written in it ends the comment early.
  assert.equal(ran.lastIndexOf("/*"), 0);
  assert.equal(ran.indexOf("*/"), ran.lastIndexOf("*/"));
  assert.ok(ran.endsWith(`*/\n${compiled}`));
});

test("Quack log structs parse error and stopped status with or without DuckDB 2.0.1 trailing fields", () => {
  const { parseRequest, statementOf } = require("../../core/engine/enginelog.js");
  const err201 = "{'message_type': PREPARE_REQUEST, 'quack_connection_id': ABC, 'query': 'SELECT * FROM no_such_table\n/*onelake:w1:1*/', 'server': NULL, 'duration_ms': 12, 'response_type': ERROR_RESPONSE, 'error': 'Catalog Error: Table with name no_such_table does not exist!\nDid you mean \\'pg_tables\\'?', 'client_address': 127.0.0.1}";
  const stErr = statementOf(parseRequest(err201));
  assert.equal(stErr.status, "error");
  assert.match(stErr.error, /no_such_table/);
  assert.match(stErr.error, /'pg_tables'/);

  const stop201 = "{'message_type': PREPARE_REQUEST, 'quack_connection_id': ABC, 'query': 'SELECT 1\n/*onelake:w1:2*/', 'server': NULL, 'duration_ms': 50, 'response_type': ERROR_RESPONSE, 'error': 'INTERRUPT Error: Interrupted!', 'client_address': 127.0.0.1}";
  assert.equal(statementOf(parseRequest(stop201)).status, "stopped");

  const ok200 = "{'message_type': PREPARE_REQUEST, 'quack_connection_id': ABC, 'query': 'SELECT 1\n/*onelake:w1:3*/', 'server': NULL, 'duration_ms': 3, 'response_type': PREPARE_RESPONSE, 'error': NULL}";
  assert.deepEqual(statementOf(parseRequest(ok200)), { conn: "ABC", window: "w1", ms: 3, sql: "SELECT 1", status: "ok", error: null });
});

test("DuckDB's log is emptied for the files it lists too, with no statement in it to move", async () => {
  const { createLogKeeper } = require("../../core/engine/enginelog.js");
  let files = 10, emptied = 0;
  const keeper = createLogKeeper({ engine: { readLog: async () => [], fileRowsLogged: () => files, emptyLog: async () => { emptied++; files = 0; } }, logs: { add() {} }, maxBytes: 1 });
  await keeper.flush();
  assert.equal(emptied, 0);
  files = 1_000_000;
  await keeper.flush();
  await keeper.flush();
  assert.equal(emptied, 1);
});
