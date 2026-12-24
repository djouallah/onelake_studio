// What a tab holds of its SQL box and its results (page/sqlbox.js, page/results.js), and a Save over a file that
// changed meanwhile (core/savefile.js): the state that once went wrong when one of its parts moved and another didn't.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createOnScreen, createRun } from "../../page/results.js";
import { createBox } from "../../page/sqlbox.js";

const { onSave } = createRequire(import.meta.url)("../../core/savefile.js");
const rows = n => ({ fields: [{ name: "a", type: "INTEGER" }], rows: Array.from({ length: n }, (_, a) => ({ a })) });

test("an earlier statement's result comes back with its own SQL, so Export and Profile are of what is shown", () => {
  const on = createOnScreen(), run = createRun();
  run.add({ sql: "select 1", res: rows(3), status: "3 rows", type: "ok" });
  run.add({ sql: "SUMMARIZE t", res: rows(1), doc: false, status: "1 row", type: "ok" });
  run.add({ sql: "select nope", res: null, status: "Query error", type: "error", error: "nope" });
  on.sql = "select nope";
  let r = run.show(0, on);
  assert.deepEqual([on.sql, on.res.rows.length, r.any, r.profile, r.status], ["select 1", 3, true, true, "3 rows"]);
  r = run.show(1, on);
  assert.deepEqual([on.sql, r.any, r.profile, on.doc], ["SUMMARIZE t", true, false, false]);
  r = run.show(2, on);
  assert.deepEqual([on.sql, on.res, r.any, r.profile], ["select nope", null, false, false]);
  assert.match(run.label(2), /^3 · select nope · error$/);
});

test("a long run holds its last results only, and says so of the rest", () => {
  const run = createRun({ keep: 2 });
  for (let i = 0; i < 4; i++) run.add({ sql: `select ${i}`, res: rows(1), status: "", type: "ok" });
  assert.deepEqual(run.list.map(r => r.res !== undefined), [false, false, true, true]);
  assert.match(run.label(0), /result not kept/);
});

test("text put in the box replaces no draft; what is typed is one", async () => {
  const kept = [];
  let text = "";
  const box = createBox({ text: () => text, saveDraft: d => kept.push(d), delayMs: 5 });
  const later = () => new Promise(r => setTimeout(r, 25));
  text = "my long query";
  box.keepDraft();
  await later();
  assert.deepEqual(kept, [{ sql: "my long query", name: null }]);
  text = "SELECT * FROM onelake_logs";
  box.hold();
  await later();
  text = "a saved one";
  box.hold({ name: "kept", saved: true });
  await later();
  assert.equal(kept.length, 1, "Logs and a saved query leave the draft as it was");
  assert.equal(box.isSaved(), true);
  text += " changed";
  assert.equal(box.isSaved(), false);
  // Its query deleted, the text is the only copy: it can be saved, and it is a draft.
  text = "a saved one";
  box.forget();
  assert.equal(box.isSaved(), false);
  await later();
  assert.deepEqual(kept.at(-1), { sql: "a saved one", name: null });
  // A file's box is no saved query.
  box.hold({ name: "q", file: { disk: "q.sql", name: "q.sql" }, saved: true });
  assert.deepEqual([box.name, box.file.name], [null, "q.sql"]);
});

test("a Save asks only when someone else changed the file, and does what was picked", async () => {
  let asked = 0;
  const save = (there, was, picked, text = "mine") => onSave({ there, was, text, ask: async () => { asked++; return picked; } });
  assert.equal(await save("old", "old"), "save");
  assert.equal(await save("\ufeffa\r\nb", "a\nb"), "save", "line ends and a byte order mark are the file's, not a change");
  assert.equal(await save("mine", "old"), "save", "it already says what is to be written");
  assert.equal(await save("theirs", null), "save", "nothing to compare with");
  assert.equal(asked, 0);
  assert.equal(await save("theirs", "old", "Overwrite"), "save");
  assert.equal(await save("theirs", "old", "Reload"), "reload");
  assert.equal(await save("theirs", "old", undefined), "cancel");
  assert.equal(await save(null, "old", undefined), "cancel", "a file that is gone is a change too");
  assert.equal(await save(null, "old", "Overwrite"), "save");
  assert.equal(asked, 5);
});
