'use strict';
// =============================================================================
// tokenstore.js — the sign-in's token cache on disk, outside any editor
// =============================================================================
// VS Code keeps its own tokens. With no editor, the refresh token is this file's, so it is encrypted
// for this Windows user with DPAPI. PowerShell does that: no
// native module to ship. It takes a moment, so what was read is held until the file changes.
// A file that can't be read (another user's, another machine's) is no sign-in, not a failure.
// =============================================================================

const { spawn } = require('node:child_process');
const fsp = require('node:fs/promises');
const { dirname, join } = require('node:path');

const dpapi = verb => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$in = [Convert]::FromBase64String([Console]::In.ReadToEnd())
$out = [Security.Cryptography.ProtectedData]::${verb}($in, $null, 'CurrentUser')
[Console]::Out.Write([Convert]::ToBase64String($out))
`;

// By its whole path: a bare name is looked for in the current folder first, which can be anyone's repository, and what
// goes to it is the token cache.
const POWERSHELL = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// The bytes through DPAPI, in base64 both ways: on stdin, so they are never on a command line.
function throughDpapi(verb, base64, run = spawn) {
  const encoded = Buffer.from(dpapi(verb), 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    const child = run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => { out += d; });
    child.stderr.resume();
    child.on('error', e => reject(new Error(`PowerShell could not start: ${e.message}`)));
    child.on('close', code => {
      if (code === 0) return resolve(out.trim());
      reject(new Error(`the token cache could not be ${verb === 'Protect' ? 'encrypted' : 'read'}: exit code ${code}`));
    });
    child.stdin.end(base64);
  });
}

const dpapiProtect = text => throughDpapi('Protect', Buffer.from(text, 'utf8').toString('base64'));
const dpapiUnprotect = base64 => throughDpapi('Unprotect', base64).then(b => Buffer.from(b, 'base64').toString('utf8'));

/**
 * @param {string} file
 * @param {object} [o]
 * @param {(text: string) => Promise<string>} [o.protect]
 * @param {(stored: string) => Promise<string>} [o.unprotect]
 */
function createTokenStore(file, { protect = dpapiProtect, unprotect = dpapiUnprotect } = {}) {
  let held;   // undefined until the file has been read: then its text, or null with none
  let seen;   // the file as it was when `held` was read or written: another process may have changed it since
  // What says the file changed: its time, its size, or that it is gone.
  const stamp = async () => {
    const st = await fsp.stat(file).catch(() => null);
    return st ? `${st.mtimeMs}:${st.size}` : 'none';
  };
  return {
    async read() {
      const now = await stamp();
      if (held !== undefined && now === seen) return held;
      const stored = now === 'none' ? null : await fsp.readFile(file, 'utf8').catch(() => null);
      held = stored ? await unprotect(stored).catch(() => null) : null;
      seen = now;
      return held;
    },
    async write(text) {
      const stored = await protect(text);
      await fsp.mkdir(dirname(file), { recursive: true });
      // Whole or not at all: another process may be reading it.
      const partial = `${file}.${process.pid}.tmp`;
      await fsp.writeFile(partial, stored);
      await fsp.rename(partial, file).catch(async e => { await fsp.rm(partial, { force: true }).catch(() => {}); throw e; });
      held = text;
      seen = await stamp();
    },
    async clear() {
      await fsp.rm(file, { force: true });
      held = null;
      seen = 'none';
    },
  };
}

module.exports = { createTokenStore, dpapiProtect, dpapiUnprotect };
