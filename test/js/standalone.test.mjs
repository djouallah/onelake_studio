// The command line with VS Code closed: where its files are, reading VS Code's settings, what it keeps,
// and the session it asks MSAL for, with MSAL and DPAPI faked. test/e2e/run-standalone.mjs runs the real
// thing from a vsix, on Windows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { pathsOf, parseSettings, readSettings, keptIn } = require("../../core/home.js");
const { createMsalSession, scopesFor, CLIENT_ID } = require("../../core/msalsession.js");
const { createTokenStore, dpapiProtect, dpapiUnprotect } = require("../../core/tokenstore.js");

const temp = () => mkdtemp(join(tmpdir(), "standalone-"));

test("its files are VS Code's for this extension, Insiders' under Insiders", () => {
  const env = { APPDATA: "C:/AppData" };
  const code = pathsOf("C:/Users/u/.vscode/extensions/djouallah.onelake-studio-0.2.10", env);
  assert.match(code.home.replaceAll("\\", "/"), /Code\/User\/globalStorage\/djouallah\.onelake-studio$/);
  assert.match(code.settingsFile.replaceAll("\\", "/"), /Code\/User\/settings\.json$/);
  const insiders = pathsOf("C:/Users/u/.vscode-insiders/extensions/x", env);
  assert.match(insiders.home.replaceAll("\\", "/"), /Code - Insiders\/User\/globalStorage/);
});

test("outside VS Code's extensions folder, its files are in a folder of their own", () => {
  const p = pathsOf("C:/Users/u/AppData/Local/OneLake Studio/app", { APPDATA: "C:/Roaming", LOCALAPPDATA: "C:/Local" });
  assert.match(p.home.replaceAll("\\", "/"), /^C:\/Local\/OneLake Studio\/data$/);
  assert.match(p.settingsFile.replaceAll("\\", "/"), /^C:\/Local\/OneLake Studio\/data\/settings\.json$/, "its own settings too");
  // With no APPDATA (macOS, Linux): under the home folder.
  assert.match(pathsOf("/opt/onelake/app", { HOME: "/home/u" }).home.replaceAll("\\", "/"), /^\/home\/u\/\.onelake-studio$/);
});

test("ONELAKE_STUDIO_HOME keeps it all somewhere else", () => {
  const p = pathsOf("anywhere", { ONELAKE_STUDIO_HOME: "/tmp/h" });
  assert.equal(p.home, "/tmp/h");
  assert.equal(p.settingsFile.replaceAll("\\", "/"), "/tmp/h/settings.json");
});

test("VS Code's settings: comments and trailing commas go, and text in a string stays", () => {
  const s = parseSettings(`{
    // a comment
    "onelakeStudio.tenantId": "a//b", /* another */
    "http.proxy": "http://p:1/,}",
    "list": [1, 2,],
  }`);
  assert.equal(s["onelakeStudio.tenantId"], "a//b");
  assert.equal(s["http.proxy"], "http://p:1/,}");
  assert.deepEqual(s.list, [1, 2]);
});

test("settings that can't be read are none, not a failure", () => {
  assert.deepEqual(parseSettings("{ not json"), {});
  assert.deepEqual(parseSettings("[1]"), {});
});

test("a settings file that is there and can't be read is said, once; a missing or empty one is not", async () => {
  const dir = await temp();
  const file = join(dir, "settings.json");
  const said = [];
  const read = () => readSettings(file, { warn: line => said.push(line) });
  assert.deepEqual(read(), {}, "no file");
  await writeFile(file, "  \n");
  assert.deepEqual(read(), {}, "an empty one");
  assert.deepEqual(said, []);
  // Saved by an editor that puts a byte order mark first: still read.
  await writeFile(file, `﻿{ "onelakeStudio.tenantId": "t" }`);
  assert.deepEqual(read(), { "onelakeStudio.tenantId": "t" });
  assert.deepEqual(said, []);
  await writeFile(file, `{ "onelakeStudio.tenantId": "t" `);
  assert.deepEqual(read(), {});
  assert.equal(said.length, 1);
  assert.ok(said[0].includes(file) && /none of its settings hold/.test(said[0]), said[0]);
  assert.equal(read().unreadable, true, "so what is on unless turned off isn't taken for on");
  said.length = 1;
  await writeFile(file, "[1]");
  assert.deepEqual(read(), {});
  assert.match(said[1], /not a \{ \} of settings/);
  await rm(dir, { recursive: true, force: true });
});

test("what is kept outlives the process, and a missing file is nothing kept", async () => {
  const dir = await temp();
  const file = join(dir, "kept.json");
  const a = keptIn(file);
  assert.equal(a.get("k", "fallback"), "fallback");
  await a.update("k", { x: 1 });
  await a.store("s", "secret");
  const b = keptIn(file);
  assert.deepEqual(b.get("k"), { x: 1 });
  assert.equal(b.get("s"), "secret");
  await b.update("k", undefined);
  assert.equal(keptIn(file).get("k", "gone"), "gone");
  await rm(dir, { recursive: true, force: true });
});

test("this client asks for each resource's .default, and MSAL adds offline_access itself", () => {
  assert.deepEqual(scopesFor(["https://storage.azure.com/user_impersonation", "offline_access"]), ["https://storage.azure.com/.default"]);
  assert.deepEqual(scopesFor(["https://api.fabric.microsoft.com/.default", "offline_access"]), ["https://api.fabric.microsoft.com/.default"]);
});

// MSAL, as much of it as a session asks of.
function fakeMsal({ accounts = [], silent, interactive } = {}) {
  const made = [];
  const removed = [];
  class PublicClientApplication {
    constructor(config) { made.push(config); }
    getTokenCache() {
      return { getAllAccounts: async () => accounts, removeAccount: async a => { removed.push(a.homeAccountId); } };
    }
    acquireTokenSilent(r) { return silent(r); }
    acquireTokenInteractive(r) { return interactive(r); }
  }
  return { made, removed, library: () => ({ PublicClientApplication }) };
}
const ALICE = { homeAccountId: "oid.tid", username: "a@contoso.com" };
const answer = (token, account = ALICE) => ({ accessToken: token, account });
const STORE = { read: async () => null, write: async () => {}, clear: async () => {} };
const STORAGE = ["https://storage.azure.com/user_impersonation", "offline_access"];

function session(fake, over = {}) {
  return createMsalSession({ tenant: () => "", store: STORE, msal: fake.library, openBrowser: async () => {}, ...over });
}

test("signs in as the Azure CLI's public client, at the tenant the setting names", async () => {
  const fake = fakeMsal({ accounts: [ALICE], silent: async () => answer("t") });
  await session(fake).session(STORAGE);
  assert.equal(fake.made[0].auth.clientId, CLIENT_ID);
  assert.match(fake.made[0].auth.authority, /\/organizations$/);
  await session(fake, { tenant: () => "my-tenant" }).session(STORAGE);
  assert.match(fake.made[1].auth.authority, /\/my-tenant$/);
});

test("a session is what signin.js gets from VS Code: the token, and homeAccountId as the account's id", async () => {
  const fake = fakeMsal({ accounts: [ALICE], silent: async () => answer("t") });
  assert.deepEqual(await session(fake).session(STORAGE), { accessToken: "t", account: { id: "oid.tid", label: "a@contoso.com" } });
});

test("with nobody signed in, no sign-in is asked for unless createIfNone says so", async () => {
  let asked = 0;
  const fake = fakeMsal({ interactive: async () => { asked++; return answer("new"); } });
  assert.equal(await session(fake).session(STORAGE), null);
  assert.equal(asked, 0);
  assert.equal((await session(fake).session(STORAGE, { createIfNone: true })).accessToken, "new");
  assert.equal(asked, 1);
});

test("one sign-in in the browser at a time: a second asker waits for it, and gets the session it made", async () => {
  // A file opened at start asks for a sign-in, and so does the tree's Sign In: one browser tab, both answered.
  const accounts = [];
  let asked = 0, finish;
  const fake = fakeMsal({ accounts,
    interactive: () => { asked++; return new Promise(r => { finish = r; }); },
    silent: async () => answer("silent") });
  const s = session(fake);
  const first = s.session(STORAGE, { createIfNone: true });
  const second = s.session(STORAGE, { createIfNone: true });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(asked, 1, "one browser sign-in");
  accounts.push(ALICE);
  finish(answer("new"));
  assert.equal((await first).accessToken, "new");
  assert.equal((await second).accessToken, "silent", "the second, asked again with no browser");
  assert.equal(asked, 1);
});

test("a sign-in the browser never finishes is given up, so what waits on it doesn't wait for ever", async () => {
  let asked = 0;
  const fake = fakeMsal({ interactive: () => { asked++; return new Promise(() => {}); } });
  const s = session(fake, { signInWaitMs: 50 });
  const first = s.session(STORAGE, { createIfNone: true });
  const second = s.session(STORAGE, { createIfNone: true });
  await assert.rejects(first, /wasn't finished/);
  await assert.rejects(second, /wasn't finished/, "the one waiting on it is told too");
  assert.equal(asked, 1);
  // And the next one opens the browser again.
  s.session(STORAGE, { createIfNone: true }).catch(() => {});
  await new Promise(r => setTimeout(r, 10));
  assert.equal(asked, 2);
});

test("a token that can't be refreshed is no session; no answer is not, since it says nothing", async () => {
  const refused = fakeMsal({ accounts: [ALICE], silent: async () => { throw Object.assign(new Error("AADSTS70008 expired"), { errorCode: "invalid_grant" }); } });
  assert.equal(await session(refused).session(STORAGE), null);
  const noAnswer = fakeMsal({ accounts: [ALICE], silent: async () => { throw Object.assign(new Error("fetch failed"), { errorCode: "network_error" }); } });
  await assert.rejects(session(noAnswer).session(STORAGE), /fetch failed/);
});

test("the Fabric API's token is asked for the same account, not whichever is first", async () => {
  const bob = { homeAccountId: "bob", username: "b@contoso.com" };
  let used;
  const fake = fakeMsal({ accounts: [bob, ALICE], silent: async r => { used = r.account; return answer("t", r.account); } });
  await session(fake).session(["https://api.fabric.microsoft.com/.default", "offline_access"], { account: { id: "oid.tid", label: "a@contoso.com" } });
  assert.equal(used, ALICE);
});

test("one account at a time: the one just signed in as", async () => {
  const bob = { homeAccountId: "bob", username: "b@contoso.com" };
  const fake = fakeMsal({ accounts: [bob, ALICE] });
  await session(fake).keepOnly("oid.tid");
  assert.deepEqual(fake.removed, ["bob"]);
});

test("the token cache: encrypted on disk, read once, and what can't be read is no sign-in", async () => {
  const dir = await temp();
  const file = join(dir, "cache.bin");
  let reads = 0;
  const store = () => createTokenStore(file, { protect: async t => `sealed:${t}`, unprotect: async s => { reads++; return s.replace("sealed:", ""); } });
  const a = store();
  assert.equal(await a.read(), null);
  await a.write("tokens");
  assert.equal(await readFile(file, "utf8"), "sealed:tokens");
  const b = store();
  assert.equal(await b.read(), "tokens");
  await b.read();
  assert.equal(reads, 1);
  await writeFile(file, "from another machine");
  const broken = createTokenStore(file, { unprotect: async () => { throw new Error("no"); } });
  assert.equal(await broken.read(), null);
  await b.clear();
  assert.equal(await createTokenStore(file, { unprotect: async s => s }).read(), null);
  await rm(dir, { recursive: true, force: true });
});

test("two processes on one token cache: each reads what the other wrote, and a sign-out in one holds in the other", async () => {
  const dir = await temp();
  const file = join(dir, "cache.bin");
  let reads = 0;
  const store = () => createTokenStore(file, { protect: async t => `sealed:${t}`, unprotect: async s => { reads++; return s.replace("sealed:", ""); } });
  const app = store(), cli = store();
  await app.write("alice");
  assert.equal(await cli.read(), "alice");
  await cli.write("bob, who signed in from the command line");
  assert.equal(await app.read(), "bob, who signed in from the command line", "not what it held");
  const before = reads;
  await app.read();
  assert.equal(reads, before, "an unchanged file is not read again");
  await cli.clear();
  assert.equal(await app.read(), null, "signed out there is signed out here");

  // And MSAL's own copy is emptied with it, so its next write doesn't bring the account back.
  const fake = fakeMsal();
  await createMsalSession({ tenant: () => "", store: app, msal: fake.library, openBrowser: async () => {} }).keepOnly("nobody");
  const plugin = fake.made[0].cache.cachePlugin;
  const given = [];
  const tokenCache = { deserialize: text => given.push(text), serialize: () => "what MSAL holds" };
  await plugin.beforeCacheAccess({ tokenCache });
  assert.deepEqual(given, ["{}"]);
  await plugin.afterCacheAccess({ tokenCache, cacheHasChanged: false });
  assert.equal(await cli.read(), null);
  await cli.write("carol");
  await plugin.beforeCacheAccess({ tokenCache });
  assert.equal(given.at(-1), "carol");
  await rm(dir, { recursive: true, force: true });
});

test("real DPAPI, where there is one: what goes in comes out, and isn't readable on disk", { skip: process.platform !== "win32" }, async () => {
  const sealed = await dpapiProtect("the refresh token");
  assert.equal(sealed.includes("refresh"), false);
  assert.notEqual(Buffer.from(sealed, "base64").toString("utf8").includes("refresh"), true);
  assert.equal(await dpapiUnprotect(sealed), "the refresh token");
});
