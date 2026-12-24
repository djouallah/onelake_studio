'use strict';
// =============================================================================
// bridge.js — the doorbell between cli.mjs and the running extension
// =============================================================================
// The extension listens on a local pipe (Windows) or socket (macOS, Linux) named after the
// user; cli.mjs connects, sends one request as a line of JSON, and gets one line back. No
// port, no network: the channel is the operating system's, and only this user can write to
// it (a Windows pipe gives other users read access at most; the socket is made 0600).
//
// One window serves at a time. Another window finds the name taken and tries again later,
// so closing the serving window hands the bridge to the next one within a minute.
//
// The command line's contract lives here too, the one file both sides of the pipe ship: what
// may be asked (COMMANDS), and what the answer's exit code means (EXIT).
// =============================================================================

const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const { join, dirname, isAbsolute } = require('node:path');
const { createHash } = require('node:crypto');

const MAX_REQUEST = 1024 * 1024;
const RETRY_MS = 30_000;
const REQUEST_MS = 10_000;   // a client has this long to send its line; the answer takes what it takes

// What an agent can branch on without reading the message.
const EXIT = { OK: 0, FAILED: 1, USAGE: 2, UNAVAILABLE: 3, NOT_CACHED: 4, TIMEOUT: 6 };
const exitName = code => Object.keys(EXIT).find(k => EXIT[k] === code) || 'FAILED';

// The --json answer to anything that failed: the same on both sides of the pipe.
const failureJson = (code, message, { retry, notes = [], detail } = {}) => JSON.stringify(
  { ok: false, error: { code: exitName(code), message, ...(retry ? { retry } : {}), ...detail }, notes });

const LISTING = ['fresh', 'csv', 'json', 'limit'];
const COMMANDS = {
  ls: { usage: 'ls [<ws> [<item>]]', max: 2, flags: LISTING },
  models: { usage: 'models [<ws>]', max: 1, flags: [...LISTING, 'downloaded'] },
  items: { usage: 'items [<ws>]', max: 1, flags: LISTING },
  files: { usage: 'files <ws> <item> [<dir>]', min: 2, max: 3, flags: LISTING },
  find: { usage: 'find <text>', min: 1, max: 1, flags: LISTING },
  table: { usage: 'table <ws> <item> <schema.table>', min: 3, max: 3, flags: ['fresh', 'csv', 'json'] },
  exists: { usage: 'exists <ws> <item> <schema.table>', min: 3, max: 3, flags: ['fresh', 'json'] },
  health: { usage: 'health <ws> <item>', min: 2, max: 2, flags: ['csv', 'json', 'limit'] },
  model: { usage: 'model <ws> <model>', min: 2, max: 2, flags: ['fresh', 'json'] },
  sql: { usage: 'sql "<query>"', min: 1, max: 1, flags: ['csv', 'json', 'limit', 'showSql', 'fresh'] },
  status: { usage: 'status', max: 0, flags: ['json'] },
  log: { usage: 'log [<text>]', max: 1, flags: ['json', 'limit'] },
};
const FLAG_NAME = { fresh: '--fresh', csv: '--csv', json: '--json', limit: '--limit', showSql: '--show-sql', downloaded: '--downloaded' };

/** What is wrong with a request, or null: asked before the extension is, and by it. */
function checkRequest(request) {
  // Whatever arrived on the pipe: a request that is no object, or whose options are none, is an unknown command.
  const { args, opts: given } = request && typeof request === 'object' ? request : {};
  const opts = given && typeof given === 'object' ? given : {};
  const [name, ...rest] = Array.isArray(args) ? args.map(String) : [];
  if (!name || !Object.hasOwn(COMMANDS, name)) {
    return `unknown command: ${name || '(none)'} — ${Object.keys(COMMANDS).join(', ')}`;
  }
  const c = COMMANDS[name];
  // A measure's name with a space, through PowerShell 5.1: the call was right as written.
  if (name === 'sql' && rest.length > c.max) {
    return `sql got ${rest.length} arguments, so the shell split the query. Send it on stdin: sql -`;
  }
  if (rest.length < (c.min || 0) || rest.length > c.max || rest.some(a => a === '')) return `usage: ${c.usage}`;
  for (const [key, flag] of Object.entries(FLAG_NAME)) {
    if (opts[key] != null && opts[key] !== false && !c.flags.includes(key)) return `${flag} is not an option of ${name}`;
  }
  if (opts.csv && opts.json) return '--csv or --json, not both';
  if (opts.limit != null && !(Number.isInteger(Number(opts.limit)) && Number(opts.limit) > 0)) {
    return `--limit takes a positive whole number, not "${opts.limit}"`;
  }
  return null;
}

// This user's own runtime folder, where the system gives one (Linux: /run/user/<uid>, which only they can
// open). Found the same way whether or not XDG_RUNTIME_DIR reached this process: the extension and a command
// line started from a shell that lacks it still name one place.
function runtimeDir() {
  const isDir = d => { try { return fs.statSync(d).isDirectory(); } catch (_) { return false; } };
  const said = process.env.XDG_RUNTIME_DIR;
  if (said && isAbsolute(said) && isDir(said)) return said;
  if (process.platform === 'linux' && typeof process.getuid === 'function') {
    const usual = `/run/user/${process.getuid()}`;
    if (isDir(usual)) return usual;
  }
  return null;
}

// Where the socket can be, the first being where it is served. In a folder of this user's own, never in the
// temp folder itself: on Linux that is /tmp, which everyone writes to, and whoever made a socket of this name
// first would be asked the questions and answer them. The runtime folder comes first: a folder in /tmp has a
// name anyone can work out and make before this user does, and the command line then refuses it.
function bridgePaths() {
  if (process.env.ONELAKE_STUDIO_BRIDGE) return [process.env.ONELAKE_STUDIO_BRIDGE];
  const user = createHash('sha256').update(os.userInfo().username).digest('hex').slice(0, 12);
  if (process.platform === 'win32') return [`\\\\.\\pipe\\onelake-studio-${user}`];
  const runtime = runtimeDir();
  return [...(runtime ? [join(runtime, 'onelake-studio', 'bridge.sock')] : []),
    join(os.tmpdir(), `onelake-studio-${user}`, 'bridge.sock')];
}
const bridgePath = () => bridgePaths()[0];

/**
 * The folder a socket is in, made if it isn't there, or why it can't be used: it must be this user's, a real
 * folder, and closed to everyone else. Nothing to check on Windows, where a pipe is in no folder, or for a path
 * the caller named. Returns null when it is fine.
 */
function socketFolder(path, { make = false } = {}) {
  if (process.platform === 'win32' || process.env.ONELAKE_STUDIO_BRIDGE === path) return null;
  const dir = dirname(path);
  if (dir === os.tmpdir()) return null;   // a path a test or a caller chose
  try {
    if (make) { try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) return `${dir} is not a folder`;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return `${dir} belongs to another user`;
    if (st.mode & 0o077) {
      if (!make) return `${dir} is open to other users`;
      fs.chmodSync(dir, 0o700);
    }
    return null;
  } catch (e) {
    return e.code === 'ENOENT' ? null : `${dir}: ${e.message}`;
  }
}

/**
 * Serve `handle(request, { signal }) -> Promise<reply>` until dispose(). `signal` aborts when
 * the client goes away: an agent's tool timing out kills the command line, and what it asked
 * for has nobody left to answer.
 */
function serveBridge({ handle, log = () => {}, path = bridgePath() }) {
  let server = null, timer = null, disposed = false;

  function start() {
    if (disposed) return;
    const unsafe = socketFolder(path, { make: true });
    if (unsafe) { log(`bridge: not serving the command line — ${unsafe}`); return; }
    server = net.createServer(sock => {
      let buf = '';
      const gone = new AbortController();
      sock.setEncoding('utf8');
      sock.on('error', () => {});
      sock.on('close', () => gone.abort());
      // A client that connects and never finishes its line would hold the socket open for good.
      sock.setTimeout(REQUEST_MS, () => sock.destroy());
      sock.on('data', async chunk => {
        buf += chunk;
        if (buf.length > MAX_REQUEST) { sock.destroy(); return; }
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        sock.removeAllListeners('data');
        sock.setTimeout(0);
        // Serialised in here too: a reply that cannot be is an answer, not a client left waiting.
        let line;
        try { line = JSON.stringify(await handle(JSON.parse(buf.slice(0, nl)), { signal: gone.signal })); }
        catch (e) { line = JSON.stringify({ out: '', err: `error: ${(e && e.message) || e}`, code: EXIT.FAILED }); }
        sock.end(line + '\n');
      });
    });
    server.on('error', e => {
      server = null;
      if (e.code !== 'EADDRINUSE') { log(`bridge: ${e.message}`); return; }
      // Taken: another window serving, or a socket file left by one that crashed.
      const probe = net.connect(path);
      probe.on('connect', () => { probe.destroy(); timer = setTimeout(start, RETRY_MS); });
      probe.on('error', () => {
        if (process.platform !== 'win32') { try { fs.unlinkSync(path); } catch (_) {} start(); }
        else timer = setTimeout(start, RETRY_MS);
      });
    });
    server.listen(path, () => {
      if (process.platform !== 'win32') { try { fs.chmodSync(path, 0o600); } catch (_) {} }
      log(`bridge: serving the command line on ${path}`);
    });
  }
  start();

  return {
    dispose() {
      disposed = true;
      clearTimeout(timer);
      if (server) server.close();
    },
  };
}

/**
 * One request to the running extension. Rejects with code 'NO_EXTENSION' when none listens or
 * it goes away before answering, and 'TIMEOUT' after `timeoutMs` (0: wait for the answer).
 */
async function askBridge(request, path, opts = {}) {
  if (path) return askAt(request, path, opts);
  // An extension from before the runtime folder was used, or one that found none, serves in the temp folder.
  const paths = bridgePaths();
  for (const [i, p] of paths.entries()) {
    try { return await askAt(request, p, opts); }
    catch (e) { if (!(e && e.nobody) || i === paths.length - 1) throw e; }
  }
}

// Whether a request can have changed something by the time its answer is lost: SQL with a word that writes in it. A
// read that only mentions one is taken for a write, which costs a retry and nothing else.
const mightWrite = ({ args = [] }) => args[0] === 'sql' && /\b(?:insert|update|delete|merge|create|drop|alter|copy)\b/i.test(args.slice(1).join(' '));
const MAY_BE_MADE = 'The write may have been made: look at what it writes to before you run it again.';

function askAt(request, path, { timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const noExtension = message => Object.assign(new Error(message), { code: 'NO_EXTENSION' });
    // A socket in a folder someone else made is someone else's: nothing is sent to it.
    const unsafe = socketFolder(path);
    if (unsafe) { reject(Object.assign(noExtension(`OneLake Studio's socket is not safe to use — ${unsafe}`), { unsent: true })); return; }
    const sock = net.connect(path);
    const timer = timeoutMs > 0 ? setTimeout(() => {
      reject(Object.assign(new Error(`no answer in ${timeoutMs / 1000}s — ${mightWrite(request) ? `the statement is told to stop. ${MAY_BE_MADE}` : 'the query is stopped'}`), { code: 'TIMEOUT' }));
      sock.destroy();
    }, timeoutMs) : null;
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify(request) + '\n'));
    sock.on('data', c => { buf += c; });
    sock.on('end', () => {
      try { resolve(JSON.parse(buf)); }
      catch (_) { reject(noExtension('the extension closed the connection without an answer')); }
    });
    sock.on('error', e => {
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') {
        // `nobody`: nothing was sent, so the next place the socket can be is asked.
        reject(Object.assign(noExtension('OneLake Studio is not running — open VS Code with the OneLake Studio extension, signed in.'), { nobody: true, unsent: true }));
      } else reject(e);
    });
    // A reset with no 'end' and no 'error' still has to answer, or the caller waits for nothing.
    sock.on('close', () => {
      clearTimeout(timer);
      reject(noExtension('the extension closed the connection without an answer'));
    });
  });
}

module.exports = { serveBridge, askBridge, mightWrite, MAY_BE_MADE, EXIT, exitName, failureJson, COMMANDS, checkRequest, MAX_REQUEST, bridgePath, bridgePaths, socketFolder };
