'use strict';
// =============================================================================
// savefile.js — a file's text saved back, when the file may have changed since it was opened
// =============================================================================

// As a text box holds it: \n for every line end, and no byte order mark.
const plain = t => String(t).replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
const sameText = (a, b) => a != null && b != null && plain(a) === plain(b);

/**
 * What to do with a Save: 'save', 'reload' (what is there now is taken instead) or 'cancel'.
 * @param {object} o
 * @param {string|null} o.there  the file as it is now; null when there is none
 * @param {string|null} [o.was]  as it was opened or last saved; null when that isn't known
 * @param {string} o.text  what is to be written
 * @param {(o: { gone: boolean }) => Promise<string|undefined>} o.ask  Overwrite, Reload, or nothing
 */
async function onSave({ there, was = null, text, ask }) {
  if (was == null || sameText(there, was) || sameText(there, text)) return 'save';
  const picked = await ask({ gone: there == null });
  return picked === 'Overwrite' ? 'save' : picked === 'Reload' && there != null ? 'reload' : 'cancel';
}

module.exports = { onSave, sameText };
