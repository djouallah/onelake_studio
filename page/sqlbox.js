// =============================================================================
// sqlbox.js — what the SQL box's text is: a saved query's, a file's, a draft, or nothing kept
// =============================================================================
// No DOM here: `text()` says what the box holds, and app.js draws the button.
// =============================================================================

/**
 * @param {object} o
 * @param {() => string} o.text  what the box holds now
 * @param {(draft: { sql: string, name: string|null }) => void} o.saveDraft  kept by the host, for the next panel
 * @param {number} [o.delayMs]
 */
export function createBox({ text, saveDraft, delayMs = 500 }) {
  let timer = null;
  const box = {
    // The saved query the text came from, or null.
    name: null,
    // The .sql file it came from: { disk, name } or { workspace, path, name }. Save writes back over it.
    file: null,
    // The text as last saved, or as the file or the saved query it came from. null: nothing is saved of it.
    saved: null,
    /** Someone else's text in the box: a query, a file, SQL to start from. Not a draft, and it replaces none. */
    hold({ name = null, file = null, saved = false } = {}) {
      clearTimeout(timer);
      box.name = file ? null : name;
      box.file = file;
      box.saved = saved ? text() : null;
    },
    isSaved: () => box.saved != null && text() === box.saved,
    /** The text is someone's own: kept, a moment after the typing stops. */
    keepDraft() {
      clearTimeout(timer);
      timer = setTimeout(() => saveDraft({ sql: text(), name: box.name }), delayMs);
    },
    /** The saved query it came from is gone, and the text is the only copy: it can be saved again. */
    forget() { box.name = null; box.saved = null; box.keepDraft(); },
  };
  return box;
}
