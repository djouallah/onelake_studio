// =============================================================================
// results.js — which result is on screen, and those of a run of several statements
// =============================================================================
// The rows and the SQL they came from move together: Export, Profile and Chart work from what is on screen, whichever
// statement of a run that is. No DOM here: app.js draws.
// =============================================================================

/** What the results pane shows: `sql` its query, `res` its rows ({ fields, rows }) or null, `doc` whether it may be a document. */
export const createOnScreen = () => ({ sql: '', res: null, doc: true });

/** A run of several statements, each with what it showed. The last `keep` results are held. */
export function createRun({ keep = 30 } = {}) {
  const list = [];
  return {
    list,
    /** @param {{ sql: string, res: object|null, doc?: boolean, status: string, type: string, error?: string|null }} entry */
    add(entry) {
      list.push(entry);
      if (list.length > keep) list[list.length - 1 - keep].res = undefined;
    },
    label(i) {
      const r = list[i], head = r.sql.replace(/\s+/g, ' ').trim();
      const what = r.res === undefined ? 'result not kept' : r.res ? `${r.res.rows.length.toLocaleString('en')} row(s)` : r.type === 'error' ? 'error' : 'stopped';
      return `${i + 1} · ${head.length > 60 ? `${head.slice(0, 60)}…` : head} · ${what}`;
    },
    /** Statement `i` on screen again, its SQL with its rows. What of it can be asked for: { any, profile }. */
    show(i, onScreen) {
      const r = list[i];
      onScreen.sql = r.sql;
      onScreen.res = r.res || null;
      onScreen.doc = r.doc !== false;
      const any = !!(r.res && r.res.rows.length);
      return { ...r, any, profile: any && !/^\s*summarize\b/i.test(r.sql) };
    },
  };
}
