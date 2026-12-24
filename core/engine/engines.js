'use strict';
// =============================================================================
// engines.js — the engine this window reads with, and the files that go with it
// =============================================================================

const { join, dirname, isAbsolute } = require('node:path');
const { existsSync, statSync, readFileSync } = require('node:fs');
const fsp = require('node:fs/promises');
const { createCatalogFile, catalogFileOf, stateFileOf, shortHash } = require('../onelake/catalogfile');
const { createLogFile, logFileOf } = require('../logfile');

/**
 * @param {object} o
 * @param {string} o.extensionDir  where this install's files are
 * @param {string} o.storageDir  what this install keeps
 * @param {boolean} o.production  an installed build, not a checkout's: a checkout keeps its own state
 * @param {string} [o.serverTag]  a server apart from the editor's, sharing what is remembered
 * @param {{ get: Function, store: Function }} o.secrets  where a server's session token is kept
 * @param {object} o.settings  settings.js
 * @param {() => string} o.httpProxy  a proxy the person set, or ''
 * @param {() => object} o.engineCallbacks  what an engine asks of this window
 * @param {Function} o.logBoot, o.logCatalog  readlog.js
 * @param {() => void} o.closePanel, o.closeAllTabs  what is on screen over an engine
 * @param {(message: string) => void} o.warn, o.showError  said to the person
 * @param {() => void} [o.reloadWindow]  where a window can be reloaded: offered when an update left it behind
 * @param {() => void} o.onStoreCleared  what is kept was replaced under this window: another window's Clear, or an import
 * @param {(line: string) => void} o.log
 */
function createEngines({ extensionDir, storageDir, production, serverTag = '', secrets, settings, httpProxy, engineCallbacks, logBoot, logCatalog,
                         closePanel, closeAllTabs, warn, showError, reloadWindow = null, onStoreCleared, hasTabs = () => false,
                         createEngine = null, now = Date.now, log }) {
  // This install's version: a server of an older install that holds the lake is replaced by this one's.
  const version = (() => {
    try { return String(JSON.parse(readFileSync(join(extensionDir, 'package.json'), 'utf8')).version || ''); } catch (_) { return ''; }
  })();
  // The disk cache's folder for all accounts: `file-cache-v1` under the folder the setting names,
  // or under the extension's storage. Always our own subfolder, so deleting an old cache can
  // never reach the user's files.
  function fileCacheRootFor() {
    const chosen = settings.read('cacheDirectory', '').trim();
    if (chosen && !isAbsolute(chosen)) {
      log(`cacheDirectory "${chosen}" is not a full path — using the default`);
      return join(storageDir, 'file-cache-v1');
    }
    return join(chosen || storageDir, 'file-cache-v1');
  }

  // Real DuckDB, in this process. Built once and kept for the window's lifetime: an engine
  // costs ~17ms to create but its extensions are loaded on first use, and doing that per
  // panel open would be paying it again for nothing.
  //
  // Loaded lazily so a failure to load the native binding — an unsupported platform, a vsix
  // built for another architecture — surfaces when the panel opens, with a message, rather
  // than taking activation down with it.
  let engine = null;
  let engineAccount = null;   // the account (fileCacheAccount) the engine was built for

  // The engine's disk cache of what it reads from OneLake (engine-host.js: the lake and its files): one
  // directory per account, like the store. Cached bytes are served without OneLake being
  // asked, so they must never be served to a different account. Set at activation and
  // whenever the account moves; null with no account known, which runs the engine without it.
  let fileCacheRoot = null;
  let fileCacheAccount = null;
  const fileCacheDirFor = key => (fileCacheRoot && key ? join(fileCacheRoot, key) : null);

  // The editor's proxy, for DuckDB's own downloads and reads: VS Code's `http.proxy` setting
  // first, then the environment variables the editor itself would honour.
  function editorProxy() {
    const configured = httpProxy();
    return configured || process.env.HTTPS_PROXY || process.env.https_proxy ||
           process.env.HTTP_PROXY || process.env.http_proxy || '';
  }

  // The shared engine (engine-client.js): DuckDB in a process of its own, one per account, with
  // every tab of every window as a client over Quack. Its session token lives in the editor's secret
  // storage, where the next window finds it.
  // One server per account and install. A rebuild of the same install replaces it (`build`).
  function sharedEngineServer(account) {
    const script = join(extensionDir, 'dist', 'engine-server.js');
    const build = (() => { try { return statSync(script).mtimeMs; } catch (_) { return 0; } })();
    const key = [account || 'none', extensionDir, ...(serverTag ? [serverTag] : [])].join('|');
    const secret = `onelakeStudio.engineSession.${shortHash(key)}`;
    // What is remembered belongs to the account, so an update keeps it. F5 has its own: the installed
    // build's server holds this file open.
    const stateKey = [account || 'none', production ? '' : 'dev'].join('|');
    return {
      key, stateKey, script, build,
      stateDir: join(storageDir, 'engine-server'),
      getToken: () => secrets.get(secret),
      setToken: token => secrets.store(secret, token),
      // The lake is the account's, one per kind of server (lakeFolder): an update's new install finds the old
      // install's server by it, and stops it. Secret storage is the extension's, whichever install asks.
      lakeKey: [stateKey, serverTag].join('|'),
      version,
      tokenOf: otherKey => secrets.get(`onelakeStudio.engineSession.${shortHash(otherKey)}`),
    };
  }
  // After an update, a window that was not reloaded still runs the old install. The new install's first
  // window takes the lake (engine-client.js joinServer), and this one, having lost its server to it, starts
  // no other: two servers on one lake is what stopped tables being read. It asks to be reloaded.
  let superseded = false;
  function leftBehind(server) {
    const { serverHolder, newerVersion } = require('./engine-client');
    const held = serverHolder(server);
    if (held && held.key !== server.key && !newerVersion(server.version, held.version)) superseded = true;
    return superseded;
  }
  let saidUpdated = false;
  function sayUpdated() {
    if (saidUpdated) return;
    saidUpdated = true;
    const { UPDATED } = require('./engine-client');
    Promise.resolve(reloadWindow ? warn(UPDATED, 'Reload Window') : warn(UPDATED))
      .then(picked => { if (picked === 'Reload Window') reloadWindow(); }, () => {});
  }
  function remoteOf(cfg) {
    const { createRemote, UPDATED } = require('./engine-client');
    const join = createRemote(cfg);
    return async () => {
      if (superseded) throw Object.assign(new Error(UPDATED), { superseded: true });
      return join();
    };
  }
  // What the store keeps, in SQLite (catalogfile.js), per account: the same file for each store made
  // for it. Opening one needs no server and no DuckDB, which is why the tree can draw first.
  const catalogFiles = new Map();
  function catalogFileFor(account) {
    if (!catalogFiles.has(account)) {
      const { stateDir, stateKey } = sharedEngineServer(account);
      catalogFiles.set(account, createCatalogFile({
        file: catalogFileOf(stateDir, stateKey),
        onCleared: () => onStoreCleared(),
        log,
      }));
    }
    return catalogFiles.get(account);
  }
  // What an older version kept for this account comes across, behind a tree already drawn, and its files
  // go: the DuckDB state file, and the JSON store. That store's blobs move to the cache folder. A failure
  // leaves them where they are, and the next window tries again.
  async function importKept(account, jsonDir, cacheDir) {
    const kept = catalogFiles.get(account);
    const say = line => log(`move: ${line}`);
    let old = null, doing = 'the state file';
    try {
      if (!kept) return;
      const server = sharedEngineServer(account);
      const stateFile = stateFileOf(server.stateDir, server.stateKey);
      const hadState = existsSync(stateFile), hadJson = existsSync(jsonDir);
      if (hadState) {
        const { openOldState } = require('./oldstate');
        old = await openOldState(stateFile);
      }
      const came = await kept.importKept({ run: old && old.run, jsonDir });
      if (came) say(`${came} entries came across`);
      if (old) {
        const logs = createLogFile({ file: logFileOf(server.stateDir, server.stateKey) });
        const rows = await old.logs();
        try { logs.add(rows); } finally { logs.close(); }
        old.close();
        old = null;
        for (const f of [stateFile, `${stateFile}.wal`, `${stateFile}.holder`, `${stateFile}.bad`, `${stateFile}.wal.bad`, stateFile.replace(/\.duckdb$/, '.log')]) {
          await fsp.rm(f, { force: true }).catch(() => {});
        }
        say(`state file: ${rows.length} log rows came across, and it is gone`);
      } else say('state file: nothing to move');
      doing = 'the JSON store';
      if (hadJson) {
        const blobs = join(jsonDir, 'blobs');
        const hadBlobs = existsSync(blobs);
        if (hadBlobs) await fsp.cp(blobs, join(cacheDir, 'blobs'), { recursive: true, force: false });
        await fsp.rm(jsonDir, { recursive: true, force: true });
        await fsp.rmdir(dirname(jsonDir)).catch(() => {});
        say(`JSON store: ${hadBlobs ? 'its blobs moved to the cache folder, and ' : ''}it is gone`);
      } else say('JSON store: nothing to move');
      if (came) onStoreCleared();
    } catch (e) {
      say(`${doing} could not be read, and is tried again next time — ${e.message}`);
    } finally {
      if (old) old.close();
    }
  }
  // Sign Out and the like stop the server of every account this window has used, joined to it or not.
  const stopServers = async () => {
    const { stopServer } = require('./engine-client');
    for (const account of catalogFiles.keys()) {
      const stopped = await stopServer(sharedEngineServer(account)).catch(e => { log(`the engine could not be stopped: ${e.message}`); return true; });
      if (!stopped) log('an engine was told to stop, and is still there');
    }
  };
  function sharedEngineRemote(options) {
    const server = sharedEngineServer(fileCacheAccount);
    const join = remoteOf({
      ...server, options,
      onGone: () => {
        // Its views and the models the tabs defined went with it, so the tabs do too.
        closePanel();
        resetEngine({ stop: false }).catch(() => {});
        if (leftBehind(server)) sayUpdated();
        else warn('OneLake Studio: the engine stopped, so its tabs closed. Opening a table starts it again.');
      },
    });
    return async () => {
      if (idleLeaving) await idleLeaving;
      return join();
    };
  }

  // Idle shutdown: when no OneLake Studio tab is open and no query/download has run for
  // `engineIdleMinutes` (default 5m; 0 disables), this window leaves the server cleanly with
  // `idle: true`. If no other window or background Keep-offline job is connected, the server
  // terminates right away to free DuckDB's RAM and starts up again transparently on next use.
  let idleTimer = null, lastActive = 0, idleLeaving = null;
  const idleMsOf = () => (settings && typeof settings.engineIdleMs === 'function' ? settings.engineIdleMs() : 5 * 60 * 1000);
  function clearIdleTimer() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }
  function scheduleIdle(delayMs = null) {
    clearIdleTimer();
    if (!engine || resetting || hasTabs()) return;
    const wait = idleMsOf();
    if (!(wait > 0)) return;
    const ms = delayMs != null ? Math.max(0, delayMs) : Math.max(0, wait - (now() - lastActive));
    idleTimer = setTimeout(() => { idleTimer = null; releaseIfIdle().catch(() => {}); }, ms);
    if (idleTimer.unref) idleTimer.unref();
  }
  function touchIdle() {
    lastActive = now();
    scheduleIdle();
  }
  async function releaseIfIdle() {
    clearIdleTimer();
    const target = engine;
    if (!target || resetting || hasTabs()) return false;
    const wait = idleMsOf();
    if (!(wait > 0)) return false;
    if (target.busy && target.busy()) { scheduleIdle(Math.min(wait, 30_000)); return false; }
    if (now() - lastActive < wait) { scheduleIdle(); return false; }
    // Don't interrupt background Parquet cache downloads still running on the server.
    const st = target.lakeStats && (!target.isUp || target.isUp()) ? await target.lakeStats().catch(() => null) : null;
    if (engine !== target || resetting || hasTabs()) return false;
    if (target.busy && target.busy()) { scheduleIdle(Math.min(wait, 30_000)); return false; }
    if (now() - lastActive < wait) { scheduleIdle(); return false; }
    if (st && (st.busy > 0 || st.queued > 0)) { scheduleIdle(Math.min(wait, 30_000)); return false; }
    engine = null;
    log(`engine idle for ${Math.round((now() - lastActive) / 1000)}s with no tabs open — stopping it`);
    const leaving = target.close({ stop: false, idle: true }).catch(() => {});
    idleLeaving = leaving.finally(() => { if (idleLeaving === leaving) idleLeaving = null; });
    await idleLeaving;
    return true;
  }

  // What the engine reads when it boots: here, or in the shared engine's process.
  function engineBootOptions(account, readme) {
    return {
      allowedPaths: readme ? [readme] : [],
      httpProxy: editorProxy(),
      // Fetched for this vsix's platform at package time (fetch-extensions.mjs); a first
      // run offline, or behind a proxy DuckDB cannot use, still has its extensions.
      bundledExtensions: join(extensionDir, 'duckdb-extensions'),
      // Beside the data cache, so the four extensions are downloaded once per install
      // rather than once per session — and never into the user's own ~/.duckdb, where
      // they would outlive the extension that fetched them.
      extensionDir: join(storageDir, 'duckdb-extensions'),
      memoryLimit: settings.read('engineMemoryLimit', '').trim(),
      threads: Math.max(0, Math.floor(Number(settings.read('engineThreads', 0)) || 0)),
      spillMaxGB: Math.max(0, Number(settings.read('engineSpillMaxGB', 0)) || 0),
      logMaxGB: Math.max(0, Number(settings.read('logMaxGB', 1)) || 0),
      maxRows: settings.maxResultRows(),
      // Always the account's folder: the lake's metadata is there. 0 GB keeps no table's files in it.
      fileCacheDir: fileCacheDirFor(account),
      // A lake can be open in one process only, and the standalone host has a server of its own.
      lakeFolder: serverTag ? `lake-${serverTag}` : 'lake',
      fileCacheMaxBytes: settings.diskCacheBytes(),
    };
  }

  // The engine a background job reads with (modeldata.js): one more client of the shared engine, as a
  // window is. Not a server of its own: the lake can be open in one process only, and a model kept
  // offline is its tables' files in the lake like any other table's. Closing it never stops the server.
  let background = null, backgroundAccount = null, lastReadme = null;
  function closeBackgroundEngine() {
    const b = background;
    background = null;
    return b ? b.close({ stop: false }).catch(() => {}) : Promise.resolve();
  }
  function backgroundEngine() {
    if (resetting) return null;
    if (background && backgroundAccount !== fileCacheAccount) closeBackgroundEngine();
    if (background) return background;
    backgroundAccount = fileCacheAccount;
    // A running engine keeps the folder it started on until it restarts (cacheDirectory), and what
    // is kept offline goes where that engine reads.
    if (!engine) fileCacheRoot = fileCacheRootFor();
    const { createEngineHost } = require('./engine-host');
    // The window's own options: if this client is the one that starts the server, it starts as a window would.
    const options = engineBootOptions(fileCacheAccount, lastReadme);
    const server = sharedEngineServer(fileCacheAccount);
    const made = createEngineHost({
      ...options,
      ...engineCallbacks(),
      remote: remoteOf({
        ...server, options,
        // Nothing is on screen over it. The next tick starts another, and carries on; not after an update
        // took the lake, which this window says once.
        onGone: () => {
          if (!superseded && leftBehind(server)) sayUpdated();
          if (background === made) { background = null; made.close().catch(() => {}); }
        },
      }),
    });
    background = made;
    return made;
  }

  // `readme` is the one file outside DuckDB's own directories the engine may read (the
  // landing query) — see the lockdown in engine-host.js.
  function ensureEngine({ readme } = {}) {
    // Being stopped: one started now would be stopped too, or left over what is about to be deleted.
    if (resetting) return null;
    // An engine holds its account's token and disk cache: one built before the account moved
    // is closed, with the panel over it, never handed to the new account.
    if (engine && engineAccount !== fileCacheAccount) {
      const old = engine;
      engine = null;
      closeAllTabs();
      old.close({ stop: true }).catch(() => {});
    }
    if (engine) { touchIdle(); return engine; }
    try {
      engineAccount = fileCacheAccount;
      fileCacheRoot = fileCacheRootFor();
      const make = createEngine || require('./engine-host').createEngineHost;
      if (readme) lastReadme = readme;
      const booting = engineBootOptions(fileCacheAccount, readme);
      engine = make({
        ...booting,
        ...engineCallbacks(),
        remote: sharedEngineRemote(booting),
        onLog: logBoot,
        onCatalog: logCatalog,
        onActivity: () => touchIdle(),
      });
      touchIdle();
    } catch (e) {
      log(`native DuckDB unavailable: ${e.message}`);
      showError(
        `OneLake Studio could not load DuckDB for this platform (${process.platform}-${process.arch}): ${e.message}`);
      engine = null;
    }
    return engine;
  }

  // Closing the engine is what revokes its credentials: the azure secret and every ATTACH
  // hold the access token BY VALUE, so an engine that outlives the sign-out keeps reading
  // OneLake for as long as the token lasts. ensureEngine builds it again on the next open, in
  // a few seconds. On the shared engine that means stopping the server, unless it has gone already.
  let resetting = 0;
  async function resetEngine({ stop = true } = {}) {
    clearIdleTimer();
    resetting++;
    try {
      const e = engine;
      engine = null;
      if (e) await e.close({ stop }).catch(() => {});
      if (idleLeaving) await idleLeaving;
      // Sign Out and Clear Cached stop what's reading too: it holds the token, and those files.
      if (stop) await closeBackgroundEngine({ stop: true });
      // A window with only the tree open isn't joined to the server, and another window may have one.
      if (stop) await stopServers().catch(() => {});
    } finally { resetting--; }
  }

  function modelsFolder() {
    return join(fileCacheRoot, 'models');
  }

  return {
    current: () => engine,
    // Whose engine that is: it can be the last account's for a moment after another signs in.
    currentAccount: () => (engine ? engineAccount : null),
    resetting: () => resetting,
    ensureEngine, resetEngine, backgroundEngine, closeBackgroundEngine,
    touchIdle, releaseIfIdle, clearIdleTimer,
    sharedEngineServer, catalogFileFor, catalogFiles, importKept,
    fileCacheRootFor, fileCacheDirFor, modelsFolder,
    cacheRoot: () => fileCacheRoot,
    setCacheRoot: dir => { fileCacheRoot = dir; },
    setCacheAccount: key => { fileCacheAccount = key; },
    cacheAccount: () => fileCacheAccount,
  };
}

module.exports = { createEngines };
