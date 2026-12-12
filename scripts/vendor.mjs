// =============================================================================
// vendor.mjs — the webview's third-party code, inside the extension
// =============================================================================
// Downloads what core/vendored.js pins — the markdown renderer, ECharts and the dax-sql
// compiler — into vendor/, which panel.js serves to the page as webview
// resources. Nothing the page runs comes from a CDN at run time.
//
// Layout, relative to vendor/:
//   npm/<pkg>@<v>/+esm.js       a jsDelivr ESM bundle, saved with a .js extension: VS Code
//                               serves webview resources by extension, and a module script
//                               refuses anything that is not JavaScript.
//   npm/<pkg>@<v>/<path>        a plain file of a package (ECharts' own build, dax-sql's
//                               modules).
// Every absolute `/npm/…` import inside a bundle is rewritten to a RELATIVE path, so the
// tree works under whatever base URI the webview gives it.
//
// Run by vscode:prepublish for every package, and once for a checkout before F5.
// vendor/ is gitignored: pinned, reproducible artifacts, not source.
import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join, dirname, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { fetchRetry } from "./fetch-retry.mjs";
import { createPins } from "./pinned-downloads.mjs";

// Every download goes through here: at most PARALLEL at once, so a cold vendor/ takes the
// slowest file's time, not the sum of a few hundred.
const PARALLEL = 8;
let active = 0;
const waiting = [];
const pins = createPins();
async function get(url) {
  if (active >= PARALLEL) await new Promise(r => waiting.push(r));
  active++;
  try { return pins.check(url, await fetchRetry(url)); }
  finally { active--; const next = waiting.shift(); if (next) next(); }
}

const { VENDOR } = createRequire(import.meta.url)("../core/vendored.js");

const here = join(dirname(fileURLToPath(import.meta.url)), "..");   // the extension root
const OUT = join(here, "vendor");
const JSDELIVR = "https://cdn.jsdelivr.net";

let files = 0, bytes = 0;

async function save(rel, buf, root = OUT) {
  const file = join(root, ...rel.split("/"));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, buf);
  files++; bytes += buf.length;
}

// "/npm/x@1/+esm" -> "npm/x@1/+esm.js"; "/npm/x@1/dist/a.mjs/+esm" -> "npm/x@1/dist/a.mjs/+esm.js"
const localOf = npmPath => npmPath.replace(/^\//, "").replace(/\/\+esm$/, "/+esm.js");

// `root`: vendor/, its tree whole on its own.
const seen = new Set();
async function esmClosure(npmPath, root = OUT) {
  if (seen.has(`${root}|${npmPath}`)) return;
  seen.add(`${root}|${npmPath}`);
  const text = (await get(JSDELIVR + npmPath)).toString("utf8");
  const deps = new Set();
  for (const m of text.matchAll(/["'](\/npm\/[^"'\s]+?)["']/g)) deps.add(m[1]);
  const at = posix.dirname(localOf(npmPath));
  let out = text;
  for (const dep of deps) {
    let rel = posix.relative(at, localOf(dep));
    if (!rel.startsWith(".")) rel = "./" + rel;
    out = out.split(`"${dep}"`).join(`"${rel}"`).split(`'${dep}'`).join(`'${rel}'`);
  }
  await save(localOf(npmPath), Buffer.from(out, "utf8"), root);
  await Promise.all([...deps].map(dep => esmClosure(dep, root)));
}

// A tree built from these exact pins is reused as it is — a restored CI cache costs no
// network. Anything else is rebuilt from scratch: a stale file from an older pin or an
// older layout must never be what the page loads.
const STAMP = join(OUT, ".pins.json");
const want = JSON.stringify(VENDOR, (k, v) => (v instanceof RegExp ? String(v) : v));
if (await readFile(STAMP, "utf8").catch(() => "") === want) {
  console.log(`vendor/ already holds these pins — nothing to fetch`);
  process.exit(0);
}
console.log(`vendoring webview libraries into ${OUT} ...`);
await rm(OUT, { recursive: true, force: true });

// Lists files of a package to vendor: uses pinned manifest URLs for already-recorded `gh/` pins
// (immune to jsDelivr's 50 MB listing limit and GitHub API rate limits), otherwise jsDelivr's
// listing API with GitHub's git-trees API as fallback for large `gh/` repositories.
async function listPackage(src, include) {
  const gh = /^gh\/([^/]+\/[^/@]+)@([^/]+)$/.exec(src);
  if (gh && !process.env.RECORD_DOWNLOAD_HASHES) {
    const prefix = `${JSDELIVR}/${src}`;
    const pinned = pins.urls(`${prefix}/`).map(u => u.slice(prefix.length)).filter(n => include.test(n));
    if (pinned.length) return pinned;
  }
  try {
    const listing = JSON.parse((await fetchRetry(`https://data.jsdelivr.com/v1/packages/${src}?structure=flat`)).toString("utf8"));
    return (listing.files || []).map(f => f.name).filter(n => include.test(n));
  } catch (e) {
    if (!gh) throw e;
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    const headers = { "User-Agent": "onelake-studio", Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const tree = JSON.parse((await fetchRetry(`https://api.github.com/repos/${gh[1]}/git/trees/${gh[2]}?recursive=1`, { headers })).toString("utf8"));
    return (tree.tree || []).filter(f => f.type === "blob").map(f => `/${f.path}`).filter(n => include.test(n));
  }
}

// The panel's tree first, then the web app's: the counts below are each's own.
await Promise.all([
  ...VENDOR.esm.map(pkg => esmClosure(`/npm/${pkg}/+esm`)),
  ...VENDOR.files.map(async f => save(`npm/${f}`, await get(`${JSDELIVR}/npm/${f}`))),
  ...VENDOR.packages.map(async ({ pkg, include, from }) => {
    // `from`: a package fetched from elsewhere than npm (jsDelivr's gh/<user>/<repo>@<commit>), still kept
    // under npm/<pkg>, which is where the page and the command line look for it.
    const src = from || `npm/${pkg}`;
    // Only which files there are, each of them held to its hash below.
    const names = await listPackage(src, include);
    if (!names.length) throw new Error(`${src}: the listing has none of the files to vendor`);
    await Promise.all(names.map(async n => save(`npm/${pkg}${n}`, await get(`${JSDELIVR}/${src}${n}`))));
  }),
]);


pins.save();
await writeFile(STAMP, want);
console.log(`vendored ${files} file(s), ${(bytes / 1e6).toFixed(1)}MB for the panel`);
