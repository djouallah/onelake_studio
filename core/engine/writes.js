'use strict';
// =============================================================================
// writes.js — SQL's writes to a lakehouse, and nothing else: its Tables, and a COPY to its Files/
// =============================================================================
// The engine passes in how a statement is run (engine-host.js). `shared()` is the shared engine's server, when this is
// a window of it, which attaches and detaches there; `own()` is this process's own connection and storage token.
// =============================================================================

const { randomBytes } = require('node:crypto');
const { sqlStr, quoteIdent, scopeOfUrl, writeOf, withTableProperties, checkPhysical, ICE_PREFIX, DELTA_PREFIX } = require('../sql');
const { sqlName, abfssUrl } = require('../names');

function createWrites({ shared, own, capabilities, isOneLakeTable, init, admin, withConn, withTables, withAuthRetry, ensureAuth,
                        allowStorage, sourceOf, runAll, runStreaming, forgetView, resolveTable, resolveLakehouse, offlineReason,
                        tableWritesAllowed, dropAllowed, copyAllowed, onWritten, onWarn }) {
  // ---------------------------------------------------------------------------
  // Writes: a lakehouse's Tables, Iceberg through its catalog and Delta by folder, and its Files/
  // ---------------------------------------------------------------------------
  // Each table is written in its own format, and a new one is made as Iceberg (deltaTarget, below).
  // DuckDB writes Iceberg only through a catalog, so a write to a table attaches the lakehouse's Iceberg REST
  // catalog for that one statement, under a name of its own, and detaches it after. Nothing stays attached for a
  // listing to find, two statements never share one, and each is attached with the token of its time. The
  // options are the ones OneLake's catalog takes: it vends no credentials (DuckDB writes the files with the
  // storage secret) and has no staged create. The token is a secret's, as an ATTACH's TOKEN shows in
  // duckdb_databases().
  const ICEBERG_URI = 'https://onelake.table.fabric.microsoft.com/iceberg';
  const iceAttached = new Set();
  let iceSecretToken = null;
  async function iceAttach(warehouse) {
    if (shared()) return shared().icebergAttach({ warehouse: String(warehouse) });
    await init();
    if (!capabilities.iceberg) throw new Error("Not run: DuckDB's iceberg extension isn't loaded, so nothing is written to a lakehouse's tables.");
    const name = `${ICE_PREFIX}${randomBytes(8).toString('hex')}`;
    await admin(async () => {
      const { conn, secretToken } = own();
      if (!secretToken) throw new Error('Not run: a write to OneLake needs a sign-in.');
      if (iceSecretToken !== secretToken) {
        const p = await conn.prepare('CREATE OR REPLACE SECRET onelake_iceberg (TYPE iceberg, TOKEN ?)');
        p.bindVarchar(1, secretToken);
        await p.run();
        iceSecretToken = secretToken;
      }
      await conn.run(`ATTACH ${sqlStr(warehouse)} AS ${quoteIdent(name)} (TYPE iceberg, URI ${sqlStr(ICEBERG_URI)}, SECRET onelake_iceberg,
        ACCESS_DELEGATION_MODE 'none', STAGE_CREATE_TABLES false, SKIP_CREATE_TABLE_METADATA_UPDATES true, DEFAULT_SCHEMA 'dbo')`);
      iceAttached.add(name);
    });
    return name;
  }
  async function iceDetach(name) {
    if (shared()) return shared().icebergDetach({ name: String(name) });
    if (!iceAttached.delete(String(name))) return false;
    await admin(() => own().conn.run(`DETACH ${quoteIdent(name)}`));
    return true;
  }

  // A Delta table is written by DuckDB's delta extension, attached by its folder for that one statement, the same
  // way: a name of its own, detached after. The attach is the table, and its name is the table's in the statement.
  // Its rows' files are written with the storage secret, and its commit to _delta_log by the extension's own
  // storage client, with the same secret's token.
  const deltaAttached = new Set();
  async function deltaAttach(folder) {
    if (shared()) return shared().deltaAttach({ folder: String(folder) });
    await init();
    if (!capabilities.delta) throw new Error("Not run: DuckDB's delta extension isn't loaded, so nothing is written to a Delta table.");
    if (!isOneLakeTable(folder)) throw new Error(`Not run: ${String(folder).slice(0, 120)} is not a OneLake table's folder.`);
    const name = `${DELTA_PREFIX}${randomBytes(8).toString('hex')}`;
    await admin(async () => {
      const { conn, secretToken } = own();
      if (!secretToken) throw new Error('Not run: a write to OneLake needs a sign-in.');
      await conn.run(`ATTACH ${sqlStr(folder)} AS ${quoteIdent(name)} (TYPE delta)`);
      deltaAttached.add(name);
    });
    return name;
  }
  async function deltaDetach(name) {
    if (shared()) return shared().deltaDetach({ name: String(name) });
    if (!deltaAttached.delete(String(name))) return false;
    await admin(() => own().conn.run(`DETACH ${quoteIdent(name)}`));
    return true;
  }

  // DuckDB's physical plan of a statement, EXPLAIN (FORMAT json), parsed: what it will run, which runs nothing.
  async function physicalOf(statement, owner) {
    const r = await withConn(c => c.runAndReadAll(`EXPLAIN (FORMAT json) ${statement}`), owner);
    const row = r.getRowObjectsJson()[0] || {};
    const text = row.explain_value != null ? row.explain_value : Object.values(row).pop();
    return JSON.parse(String(text));
  }

  // The Delta table a write goes to, by its folder, or null for one written through the Iceberg catalog: an Iceberg
  // table, or a new one made as Iceberg. A Delta table's Iceberg face in OneLake is read only, so it is written by
  // the delta extension instead, which adds rows only: anything else to it is refused here, a DROP included.
  // What the store holds says it first. A Delta table is asked of OneLake again: one dropped and made again as
  // Iceberg has a Delta log beside it that is OneLake's conversion, which is never to be written.
  async function deltaTarget(w) {
    const ref = { kind: 'lakehouse', ...w.ref };
    let r = null;
    try {
      r = await resolveTable(ref, {});
      if (r && r.deltaTable) r = await resolveTable(ref, { fresh: true });
    } catch (e) {
      // Not there: a CREATE makes it, as Iceberg; a DROP is DuckDB's to answer, or IF EXISTS does nothing.
      if (w.what === 'create table' || w.what === 'drop table') return null;
      throw e;
    }
    if (!r || !r.deltaTable) return null;
    const name = sqlName(r);
    if (w.what === 'drop table') notRunError(`${name} is a Delta table, and DuckDB can't drop one`);
    if (w.what === 'create table') notRunError(`${name} is already there, as a Delta table`);
    if (w.what !== 'insert') notRunError(`${name} is a Delta table, and DuckDB's only write to a Delta table is INSERT`);
    return { folder: r.deltaTable };
  }
  const notRunError = why => { throw new Error(`Not run: ${why}.`); };

  /**
   * One statement that writes (sql.js writeOf), run: refused unless DuckDB's own plan of it writes what its text
   * says, where it says. Never sent twice: a failure is said, not tried again. `emit` streams its answer in batches.
   */
  async function runWrite(sql, { owner, begin = () => {}, signal, emit = null }) {
    // A new table's Parquet, as Direct Lake reads it best, with nothing asked of whoever wrote it (sql.js TABLE_PROPERTIES).
    sql = withTableProperties(sql);
    const w = writeOf(sql);
    // The Writes settings (onelakeStudio.allowTableWrites, allowDropTable, allowCopyToFiles): nothing is sent while the
    // one a statement needs is off, whoever sends it. A COPY to Files/ needs only its own; a DROP TABLE or DROP SCHEMA
    // needs both of the tables' ones.
    if (w.target === 'file' ? !copyAllowed() : !tableWritesAllowed()) {
      throw Object.assign(new Error(w.target === 'file'
        ? "Not run: COPY to Files/ is off. Turn on Allow Copy to Files in OneLake Studio's settings."
        : "Not run: writing to a lakehouse's tables is off. Turn on Allow Table Writes in OneLake Studio's settings."), { writesOff: true });
    }
    if ((w.what === 'drop table' || w.what === 'drop schema') && !dropAllowed()) {
      throw Object.assign(new Error(`Not run: ${w.what.toUpperCase()} is off. Turn on Allow Drop Table in OneLake Studio's settings.`), { writesOff: true });
    }
    const why = offlineReason();
    if (why) {
      throw Object.assign(new Error(`Not run: a write needs OneLake, and ${why === 'no internet' ? 'there is no internet' : 'you are not signed in'}.`), { offline: true });
    }
    if (!resolveLakehouse) throw new Error('Not run: this engine writes to no lakehouse.');
    // The token first: the write's catalog is attached with it.
    await ensureAuth();
    const lh = await resolveLakehouse({ workspace: w.ref.workspace, item: w.ref.item, name: sql.slice(w.start, w.end) });
    let attached = null, delta = null, sent = false;
    const place = text => sql.slice(0, w.start) + text + sql.slice(w.end);
    try {
      let statement;
      if (w.target === 'file') {
        const url = abfssUrl(lh.workspace, `${lh.item}/Files`) + w.ref.path.slice('/Files'.length);
        statement = place(sqlStr(url));
      } else {
        const target = w.target === 'table' ? await deltaTarget(w) : null;
        const folder = target && target.folder;
        await allowStorage([...(lh.scopes || []), ...(folder ? [scopeOfUrl(folder)] : [])]);
        if (folder) {
          delta = await deltaAttach(folder);
          // The table is the attached folder's own, as the delta extension names it: <alias>.main.<alias>.
          statement = place([delta, 'main', delta].map(quoteIdent).join('.'));
        } else {
          attached = await iceAttach(lh.warehouse);
          statement = place([attached, w.ref.schema, ...(w.target === 'table' ? [w.ref.table] : [])].map(quoteIdent).join('.'));
        }
      }
      const never = () => false;
      const res = await withAuthRetry(() => withTables(statement, async run => {
        // DuckDB's physical plan of it, as it will run, on the connection it runs on (sql.js checkPhysical).
        checkPhysical(await physicalOf(run, owner), w.what, { delta: !!delta });
        begin();
        sent = true;
        if (!emit) return runAll(run, owner);
        return { done: true, numRows: await withConn(c => runStreaming(c, run, emit), owner) };
      }, never, { signal }), never);
      return res;
    } finally {
      if (attached) await iceDetach(attached).catch(e => onWarn(`a write's Iceberg catalog was not detached — ${e.message}`));
      if (delta) await deltaDetach(delta).catch(e => onWarn(`a write's Delta table was not detached — ${e.message}`));
      // What it wrote, read again: the listing, and a table's new snapshot into the lake, so the next read is of it.
      // Waited for, so a SELECT right after reads what was written; once it was sent, whatever happened: a statement
      // that failed may still have committed.
      if (sent) await written(w, lh);
    }
  }
  async function written(w, lh) {
    const item = { workspace: lh.workspace, item: lh.item };
    if (w.target === 'file') {
      const dir = w.ref.path.replace(/^\/Files\/?/, '').split('/').slice(0, -1).join('/');
      try { onWritten({ kind: 'files', ...item, dir }); } catch (_) {}
      return;
    }
    try { onWritten({ kind: 'tables', ...item }); } catch (_) {}
    if (w.target === 'table') {
      // The view a statement made of the table reads its old snapshot: made again on its next read.
      forgetView(sqlName({ kind: 'lakehouse', ...w.ref }));
      // A dropped table has nothing to read again: the listing above no longer has it.
      if (w.what === 'drop table') return;
      await sourceOf({ kind: 'lakehouse', ...w.ref }, { fresh: true })
        .catch(e => onWarn(`${w.ref.workspace}.${w.ref.item}.${w.ref.schema}.${w.ref.table} was written, and its new snapshot isn't read yet — ${e.message}`));
    }
  }

  return { runWrite, physicalOf, iceAttach, iceDetach, deltaAttach, deltaDetach };
}

module.exports = { createWrites };
