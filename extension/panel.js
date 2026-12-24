'use strict';
// =============================================================================
// panel.js — the webview that hosts the app
// =============================================================================
// The page is a view and nothing else. It holds no credential, opens no connection and
// loads nothing from the network: every DuckDB statement and every OneLake read goes over
// one message channel to the host (host.js), and its few libraries ship inside the
// extension (vendor/, served as webview resources).
// =============================================================================

const vscode = require('vscode');
const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');
const { renderPage } = require('./html');
const { answer } = require('../core/host');
const { webviewRoot } = require('./webview');
const { PINS } = require('../core/vendored');
const { NAME } = require('../core/title');
const { createSettings } = require('../core/settings');

// A webview is a sandboxed iframe with no CSP of its own, so this is the only thing
// between the page and the network — and the page needs none. Its scripts are its own and
// the vendored libraries, both webview resources (cspSource); it connects to nothing.
// No 'unsafe-eval', no wasm, no worker: the engine is native in the host. A script in
// this page can send SQL to that engine, so a CDN — or any origin — that could put a
// script here would be a complete machine; there is none to put one.
function csp(webview, nonce) {
  return [
    `default-src 'none'`,
    `img-src ${webview.cspSource} data: blob:`,
    `font-src ${webview.cspSource}`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src ${webview.cspSource} 'nonce-${nonce}'`,
    `connect-src ${webview.cspSource}`,
    // Neither is covered by default-src. A <base> would re-point every relative script
    // URL; a form could post page content anywhere.
    `base-uri 'none'`,
    `form-action 'none'`,
  ].join('; ');
}

async function buildHtml(webview, siteUri, cfg) {
  const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(siteUri, 'index.html'));
  const nonce = crypto.randomBytes(16).toString('base64');
  return renderPage(new TextDecoder('utf-8').decode(bytes), {
    base: webview.asWebviewUri(siteUri).toString(),
    nonce,
    csp: csp(webview, nonce),
    config: cfg,
  });
}

// The tabs of this window, each with its own views and its own Stop. Opening OneLake Studio again
// reveals the active one; what the tree opens asks for another (openPanel's newTab). A tab opened
// on a table, a file, a model or an app is that one's (its `key`): opened again, its tab comes forward (revealTab) and
// no other is made.
const tabs = new Set();
let active = null;

// What a tab says (title.js): kept for a tab not open yet, numbered past the first.
let tabText = NAME;
const titleOf = number => (number > 1 ? `${tabText} (${number})` : tabText);
function setPanelTitle(text) {
  tabText = text;
  for (const tab of tabs) tab.panel.title = tab.name || titleOf(tab.number);
}
// A tab opened on something says what it is, as a file's tab does. Only the rest are numbered.
function nextNumber() {
  const taken = new Set([...tabs].filter(t => !t.name).map(t => t.number));
  let n = 1;
  while (taken.has(n)) n++;
  return n;
}
function nameActiveTab(name) {
  if (!active || !name) return;
  active.name = name;
  active.panel.title = name;
}

// The page cannot be told to open anything until its script is listening. A click in the
// tree that lands before that must not be dropped, so it waits here until app.js says it
// is. Listening is not booted: each of the page's handlers waits for the engine itself, so
// a semantic model handed over as text is drawn while DuckDB is still starting.
// Only the last one is kept: they are all "show me this", and replaying a
// queue of them would open four tables in a row to arrive where one click asked for.
let pending = null;   // for a tab not made yet; a tab being made holds its own

function postToPanel(msg) {
  if (active && active.ready) active.panel.webview.postMessage(msg);
  else if (active) active.pending = msg;
  else pending = msg;
}

// For messages that describe the present rather than ask for something: read counts, cache
// state. Deliberately NOT buffered — `pending` holds exactly one message, so parking a
// stat there would throw away the click that is waiting to be delivered, and a stat
// replayed after a boot describes reads the user has long since stopped waiting for.
function postLive(msg) {
  for (const tab of tabs) if (tab.ready) tab.panel.webview.postMessage(msg);
}

// The settings the page reads itself, sent when it opens and again when one changes.
function panelSettings() {
  const config = vscode.workspace.getConfiguration('onelakeStudio');
  return { tableOpensOn: config.get('tableOpensOn', 'stats'),
           gridThousandsSeparator: config.get('gridThousandsSeparator', false),
           // A table's first look: the Data tab, a preview in the box.
           selectTopRows: createSettings((k, d) => config.get(k, d)).selectTopRows() };
}

// The page's one channel to the host (host.js): DuckDB statements and OneLake reads,
// answered here. postMessage THROWS once the panel is disposed, and a call can settle after
// exactly that — a query still streaming when the tab is closed. Nobody is listening; the
// result is simply dropped rather than becoming an unhandled rejection.
function wireEngine(panel, engine, methods = {}) {
  const post = msg => { try { panel.webview.postMessage(msg); } catch (_) {} };
  return msg => answer({ methods, engine }, msg, post);
}

// Single-flight: two near-simultaneous opens (a tree click racing the Open command) must
// not create two panels — the check on `current` alone has an await between it and the
// assignment, and the loser of that race was orphaned holding an engine bridge forever.
let opening = null;
// How many times every tab was closed: one being built meanwhile doesn't survive that.
let closes = 0;
const tabListeners = new Set();
const notifyTabs = () => { for (const fn of tabListeners) try { fn(panelOpen()); } catch (_) {} };
function onTabsChanged(fn) {
  tabListeners.add(fn);
  return () => { tabListeners.delete(fn); };
}

function openPanel(context, opts = {}) {
  if (active && !opts.newTab) { revealPanel(); return Promise.resolve(active.panel); }
  // Quick clicks on two things are two tabs: the second waits for the first's.
  if (opening && opts.newTab) return opening.catch(() => {}).then(() => openPanel(context, opts));
  if (!opening) {
    opening = openPanelUncontended(context, opts).finally(() => { opening = null; notifyTabs(); });
    notifyTabs();
  }
  return opening;
}

async function openPanelUncontended(context, { onOpened, onBoot, onBootFailed, engine, host, build, draft, viewTag, key } = {}) {
  const closesBefore = closes;
  const { page: siteUri, readme: readmeUri } = await webviewRoot(context.extensionUri,
    { dev: context.extensionMode === vscode.ExtensionMode.Development });
  const vendorUri = vscode.Uri.joinPath(context.extensionUri, 'vendor');
  const number = nextNumber();
  const panel = vscode.window.createWebviewPanel(
    'onelakeStudio', titleOf(number),
    vscode.ViewColumn.Active, {
      enableScripts: true,
      // DuckDB spends real time and network booting; tearing it down whenever the tab
      // loses focus would make the extension feel broken.
      retainContextWhenHidden: true,
      // The page, and the vendored libraries it imports. Nothing else on disk.
      localResourceRoots: [siteUri, vendorUri],
    });
  // The activity bar already has this icon; the editor tab was getting the generic one.
  panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'onelake.svg');

  try {
    panel.webview.html = await buildHtml(panel.webview, siteUri, {
      // Which build this is ({ version, commit, dev }), for the page's status bar.
      build: build || {},
      // The SQL box's text when the last panel closed.
      draft: draft || null,
      // What makes this tab's views its own, on an engine other tabs share (data.js uniqueView).
      viewTag: viewTag || null,
      // Where the vendored libraries are (cdn.js builds every URL from it), and which
      // versions — core/vendored.js, the same list vendor.mjs shipped.
      vendorBase: panel.webview.asWebviewUri(vendorUri).toString(),
      pins: PINS,
      // The landing query reads the packaged README. A filesystem path, not a webview
      // URI: the query runs in the host, where DuckDB is, and the engine's lockdown lets
      // it read exactly this file.
      readmeUrl: readmeUri.fsPath,
      // The most rows a result keeps: the number this engine was built with.
      maxRows: engine ? engine.maxRows : undefined,
      ...panelSettings(),
    });
  } catch (e) {
    panel.dispose();
    throw e;
  }
  // Every tab was closed while this one was being built, for an engine that is gone by now.
  if (closes !== closesBefore) {
    panel.dispose();
    return null;
  }

  // This tab's own view of the engine and of the host's methods: its Stop reaches its statements
  // and no other tab's, and what the host says of a read goes to the tab that asked.
  const post = msg => { try { panel.webview.postMessage(msg); } catch (_) {} };
  const tabEngine = engine ? engine.forTab() : null;
  const onCall = engine ? wireEngine(panel, tabEngine, host(tabEngine, post)) : null;
  const tab = { panel, number, ready: false, pending, key: key || null };
  pending = null;
  // The panel's own listeners die with the panel. Pushed onto context.subscriptions they
  // piled up — one more pair per panel ever opened in the window.
  const disposables = [];

  panel.webview.onDidReceiveMessage(msg => {
    if (!msg) return;
    if (msg.type === 'call') {
      if (onCall) onCall(msg);
      else panel.webview.postMessage({ type: 'error', id: msg.id,
        message: 'the native engine is not available in this build' });
    } else if (msg.type === 'ready') {
      tab.ready = true;
      if (tab.pending) { panel.webview.postMessage(tab.pending); tab.pending = null; }
    } else if (msg.type === 'boot-failed') {
      // The engine did not come up, so `ready` never will — a click parked in `pending`
      // is not going to be delivered, and holding it silently was this failure's old
      // shape: a spinner that never moves and a message that never comes.
      tab.pending = null;
      if (onBootFailed) onBootFailed(String(msg.message || 'the engine failed to start'));
    } else if (msg.type === 'showing') {
      // Whether the tab shows what it was opened on, or a query run from its box has taken its place.
      tab.away = !msg.on;
    } else if (msg.type === 'show-log') {
      // The read indicator in the panel's status bar is clickable, and this is what it
      // does: the breakdown it summarises lives in the output channel.
      vscode.commands.executeCommand('onelakeStudio.showLog');
    } else if (msg.type === 'boot' && onBoot) {
      // The engine's own boot timing, printed beside the read log — a boot whose reads
      // are all fast and whose total is slow says where the time went.
      onBoot(msg);
    } else if (msg.type === 'opened' && onOpened) {
      // The page timed a click from arrival to rendered and is reporting the total —
      // the one number the per-read lines cannot add up to, because the wait includes
      // everything between the reads: the worker, the catalog, the rendering.
      onOpened(msg);
    }
  }, null, disposables);

  // A click lands in the tab last on top.
  panel.onDidChangeViewState(e => { if (e.webviewPanel.active) active = tab; }, null, disposables);

  panel.onDidDispose(() => {
    tabs.delete(tab);
    if (active === tab) active = [...tabs].pop() || null;
    notifyTabs();
    // A query still scanning for a tab that no longer exists is pure cost — CPU, and a
    // OneLake read that nobody will see.
    if (tabEngine) tabEngine.call('cancel').catch(() => {}).finally(() => tabEngine.dispose());
    for (const d of disposables.splice(0)) { try { d.dispose(); } catch (_) {} }
  }, null, disposables);
  tabs.add(tab);
  active = tab;
  notifyTabs();
  return panel;
}

// Disposing the panel is how switching account takes effect: the page's views, its rows and
// its memo of each table's metadata belong to the old identity and go with it. Rebinding the
// token alone would leave the previous account's tables on screen.
function closePanel() {
  closes++;
  pending = null;
  for (const tab of [...tabs]) tab.panel.dispose();   // onDidDispose takes each out of `tabs`
}

// The panel already on screen, brought forward — and nothing else. A tree click on a
// second table used to repeat the whole open: an account-provider RPC, the README lookup,
// the engine check. None of it can have changed while the panel lives (a sign-out or an
// account switch closes it), so a click on a live panel is a reveal and a message.
// It stays in its own column: brought to the front there, not moved over the editor the user is
// in. Wherever the user put it is where it goes on showing.
function revealPanel() {
  if (!active) return false;
  active.panel.reveal(active.panel.viewColumn);
  return true;
}

// Whether there is a panel to put a name in (including one currently being opened).
const panelOpen = () => tabs.size > 0 || !!opening;

// The tab opened on `key`, brought forward where it is, and the tab a click lands in. False: none. 'away': it shows
// something else now, so what was clicked is still to be handed to it.
function revealTab(key) {
  const tab = key ? [...tabs].find(t => t.key === key) : null;
  if (!tab) return false;
  active = tab;
  tab.panel.reveal(tab.panel.viewColumn);
  return tab.away ? 'away' : true;
}

module.exports = { openPanel, setPanelTitle, nameActiveTab, closePanel, revealPanel, revealTab, panelOpen, onTabsChanged, postToPanel, postLive, panelSettings };
