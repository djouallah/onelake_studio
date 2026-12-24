'use strict';
// =============================================================================
// tabsession.js — a tab's own DuckDB session: what it keeps lasts from one statement to the next
// =============================================================================

const { AsyncLocalStorage } = require('node:async_hooks');

/**
 * @param {object} o
 * @param {(owner: object, at: number|undefined) => void} o.stillWanted  throws when a Stop came since `at`
 * @param {WeakSet} o.interrupted  the connections a Stop reached
 * @param {Set<Promise>} o.inFlight  statements running, which the engine waits for as it closes
 * @param {() => object|null} o.current  the DuckDB there is now; null once the engine is closed
 */
function createTabSessions({ stillWanted, interrupted, inFlight, current }) {
  // A tab's own DuckDB session: every statement of the tab runs on it, one at a time, so what DuckDB keeps on a
  // connection (SET VARIABLE, TEMP tables and views) is the tab's from one statement to the next, as in any DuckDB
  // session. On the shared server it is an attach of the tab's own (engine-client.js session); here, a connection
  // kept open. A Stop ends it: what the stopped statement was reading can keep it busy for a minute, so the next
  // statement starts a new one, and what the old one kept is gone (`sessionCleared` on the stopped statement's error,
  // when it kept anything). `owner` is the tab's: cancel() interrupts the connection running now.
  const inSession = new AsyncLocalStorage();
  function tabSession(owner) {
    let open = null, chain = Promise.resolve(), ended = false;
    const session = {
      // Whether it holds anything a Stop would take: a variable, a temporary table or view.
      kept: false,
      run(fn) {
        // A statement inside one of its own (a write's EXPLAIN, then the write) is on the same connection already.
        const here = inSession.getStore();
        if (here && here.session === session) return fn(here.conn);
        const at = owner.stops;
        const go = async () => {
          const instance = current();
          if (!instance || ended) throw new Error('the engine was closed');
          // Behind another statement of the tab's when Stop came: it stops too.
          stillWanted(owner, at);
          if (!open) open = await openSession(instance, session);
          const mine = open;
          const c = await mine.connect();
          owner.add(c);
          let stopped = false;
          try { stillWanted(owner, at); return await inSession.run({ session, conn: c }, () => fn(c)); }
          catch (e) {
            if (interrupted.has(c) && e && typeof e === 'object') {
              stopped = true;
              try { e.cancelled = true; if (session.kept) e.sessionCleared = true; } catch (_) {}
            }
            throw e;
          } finally {
            owner.delete(c);
            try { c.closeSync(); } catch (_) {}
            if (stopped && open === mine) { open = null; session.kept = false; session.duckNames = null; mine.close(); }
          }
        };
        const run = chain.then(go, go);
        chain = run.catch(() => {});
        inFlight.add(run);
        const done = () => inFlight.delete(run);
        run.then(done, done);
        return run;
      },
      close() {
        ended = true;
        if (open) { open.close(); open = null; }
      },
    };
    return session;
  }
  // The server lost the tab's session under it (engine-client.js session): the statement goes again on a new one,
  // unless the old one kept something, which the tab is told is gone.
  async function openSession(instance, session) {
    if (instance.session) {
      return instance.session({
        lost() {
          const kept = session.kept;
          session.kept = false;
          session.duckNames = null;
          if (kept) {
            throw Object.assign(new Error("The engine started again, so this tab's temp tables and variables are gone. Run the statement again."),
              { sessionCleared: true });
          }
        },
      });
    }
    const c = await instance.connect();
    // Kept open between statements: closeSync is the session's, at its end.
    const kept = new Proxy(c, { get: (t, k) => (k === 'closeSync' ? () => {} : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) });
    return { connect: async () => kept, close() { try { c.closeSync(); } catch (_) {} } };
  }

  return tabSession;
}

module.exports = { createTabSessions };
