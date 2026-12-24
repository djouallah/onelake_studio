'use strict';
// =============================================================================
// home.js — where this install keeps its files, and what it remembers there, with no editor
// =============================================================================
// VS Code hands the extension its storage folder, its settings and its globalState. The command line with
// VS Code closed has none of that, and reads the extension's places itself.
// No `vscode` import.
// =============================================================================

const { join } = require('node:path');
const { homedir } = require('node:os');
const { readFileSync, writeFileSync, renameSync } = require('node:fs');
const { stripBom } = require('./names');

const EXTENSION_ID = 'djouallah.onelake-studio';

// Where this install keeps its files. The extension's, under VS Code (its command line with VS Code closed reads
// them too: it is the extension's): VS Code's folder for it. Anything else (a checkout, say): a folder of its
// own.
// ONELAKE_STUDIO_HOME keeps it all somewhere else.
function pathsOf(extensionDir, env = process.env) {
  if (env.ONELAKE_STUDIO_HOME) return { home: env.ONELAKE_STUDIO_HOME, settingsFile: join(env.ONELAKE_STUDIO_HOME, 'settings.json') };
  const product = /[\\/]\.vscode-insiders[\\/]/i.test(extensionDir) ? 'Code - Insiders' : 'Code';
  const user = join(env.APPDATA || '', product, 'User');
  if (/[\\/]\.vscode(-insiders)?[\\/]/i.test(extensionDir)) return { home: join(user, 'globalStorage', EXTENSION_ID), settingsFile: join(user, 'settings.json') };
  const own = env.LOCALAPPDATA || env.APPDATA ? join(env.LOCALAPPDATA || env.APPDATA, 'OneLake Studio', 'data')
    : join(env.HOME || homedir(), '.onelake-studio');
  return { home: own, settingsFile: join(own, 'settings.json') };
}

// VS Code's settings.json allows comments and trailing commas. Text in a string is left alone.
// Throws when the text is not settings.
function settingsOf(text) {
  const plain = stripBom(text).replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, m => (m[0] === '"' ? m : ''))
    .replace(/"(?:[^"\\]|\\.)*"|,(\s*[}\]])/g, (m, tail) => (m[0] === '"' ? m : tail));
  if (!plain.trim()) return {};
  const v = JSON.parse(plain);
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('it is not a { } of settings');
  return v;
}

function parseSettings(text) {
  try { return settingsOf(text); } catch (_) { return {}; }
}

// No file is no settings, and nothing to say. A file that is there and can't be read is said (`warn`): its
// settings, the tenant among them, would otherwise be gone with no word of why. What it answers then is marked
// `unreadable`, for what is on unless it is turned off: nobody knows whether it was.
const UNREADABLE = () => Object.defineProperty({}, 'unreadable', { value: true });
function readSettings(file, { warn = () => {} } = {}) {
  let text;
  try { text = readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return {};
    warn(`${file} could not be read, so none of its settings hold, and SQL writes nothing: ${e.message}`);
    return UNREADABLE();
  }
  try { return settingsOf(text); }
  catch (e) {
    warn(`${file} could not be read as settings, so none of its settings hold, and SQL writes nothing: ${e.message}`);
    return UNREADABLE();
  }
}

// A small JSON file with what VS Code's globalState and secrets hold there. Only this user can read it
// (their own profile's folder, and 0600 elsewhere). What's secret in it opens a local port, no more.
function keptIn(file) {
  const load = () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch (_) { return {}; } };
  const put = (key, value) => {
    const all = load();
    if (value === undefined) delete all[key]; else all[key] = value;
    const partial = `${file}.${process.pid}.tmp`;
    writeFileSync(partial, JSON.stringify(all), { mode: 0o600 });
    renameSync(partial, file);
  };
  return {
    get: (key, fallback) => { const v = load()[key]; return v === undefined ? fallback : v; },
    update: async (key, value) => put(key, value),
    store: async (key, value) => put(key, value),
  };
}

// The commit this build was packaged at (scripts/stage-webview.mjs writes it), as the status bar's stamp reads it.
function commitOf(extensionDir) {
  try { return String(JSON.parse(readFileSync(join(extensionDir, 'webview', 'build.json'), 'utf8')).commit || 'unknown'); }
  catch (_) { return 'unknown'; }
}

module.exports = { pathsOf, parseSettings, readSettings, keptIn, commitOf };
