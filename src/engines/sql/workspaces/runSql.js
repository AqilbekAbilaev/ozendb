import { engineOf } from '../../index.js'
import { errMessage } from '../../../utils/errors'
import { createSelection } from '../../../composables/useRowSelection'
import { mainResult } from './resultSets.js'

// A SQL editor's runs against one connection, through its engine's commands
// (engineOf(run).sql.api): the last result, a line per run, the plan Explain found, and
// the Manual-mode transaction. Runtime only — the SQL itself is the tab's lasting state,
// passed in to each call. `database`, when it names a database other than the
// connection's own, opens a second database on the same server (#124) — `null`
// behaves exactly as the connection's own.
export function createSqlRun(engine, connectionId, database = null) {
  return {
    engine, connectionId, database,
    result: null, shown: 0, error: null, running: false, runId: null, messages: [],
    txn: 'auto', txId: null,
    plan: null, planError: null, explaining: false, explainId: null,
    selection: createSelection(),
  }
}

const apiOf = (run) => engineOf(run).sql.api

const log = (run, ok, text, ms) => { run.messages = [...run.messages, { at: new Date(), ok, text, ms }] }

// Runs `sql` and keeps the outcome on `run`, with a line per run in its messages. A
// second run while one is in flight is ignored; the one in flight can be cancelled. A
// run that succeeds joins the connection's history. With `run.txn` 'manual', runs go
// into its transaction (`run.txId`), begun by the first of them.
export async function runSql(run, sql) {
  if (run.running) return
  run.running = true
  run.error = null
  run.runId = crypto.randomUUID()
  try {
    if (run.txn === 'manual' && !run.txId) await begin(run)
    run.result = await apiOf(run).runQuery(run.connectionId, sql, run.runId, run.txId ?? null, run.database)
    run.shown = mainResult(run.result)
    // A script answers with its last statement's result, and each statement's in `statements`.
    for (const done of run.result.statements ?? [run.result]) log(run, true, outcome(done), done.elapsedMs)
    apiOf(run).pushHistory(run.connectionId, sql).catch(() => {})
  } catch (e) {
    run.error = errMessage(e)
    run.result = null
    log(run, false, run.error)
  } finally {
    run.running = false
    run.runId = null
    run.selection = createSelection()
  }
}

// Puts another of the run's results (resultSets.js) in the grid, with nothing selected.
export function showResult(run, index) {
  run.shown = index
  run.selection = createSelection()
}

async function begin(run) {
  const txId = crypto.randomUUID()
  await apiOf(run).beginTransaction(run.connectionId, txId, run.database)
  run.txId = txId
}

// Commits (or rolls back) the run's transaction. It's over either way — a failed
// commit included, which the backend has rolled back.
export async function endTransaction(run, commit) {
  const txId = run.txId
  if (!txId) return
  run.txId = null
  try {
    const api = apiOf(run)
    await (commit ? api.commitTransaction : api.rollbackTransaction)(txId)
    log(run, true, commit ? 'COMMIT' : 'ROLLBACK')
  } catch (e) {
    log(run, false, errMessage(e))
  }
}

// For a tab going away: rolls back its open transaction, if any, and says whether
// there was one.
export async function abandonTransaction(run) {
  const txId = run?.txId
  if (!txId) return false
  run.txId = null
  try {
    await apiOf(run).rollbackTransaction(txId)
  } catch {
    // The tab is going away; there is no one left to tell.
  }
  return true
}

// What a run did, in a line: the rows a query returned, or the rows a statement changed.
export function outcome({ rows, rowsAffected }) {
  if (rowsAffected == null) return `SELECT ${rows.length}`
  return `${rowsAffected} row${rowsAffected === 1 ? '' : 's'} affected`
}

// Stops what is in flight, a run, an Explain or both; each then ends with a "cancelled"
// error, handled like any other.
export function cancelSql(run) {
  return Promise.all([run.runId, run.explainId].filter(Boolean).map(id => apiOf(run).cancelQuery(run.connectionId, id)))
}

// Explains `sql`, keeping the plan (or why there isn't one) on the run. It has an id of
// its own, so cancelSql can stop it while it runs alongside a run. A newer Explain
// replaces it: once replaced, its answer changes nothing.
export async function explainSql(run, sql) {
  const id = crypto.randomUUID()
  run.explaining = true
  run.planError = null
  run.explainId = id
  let plan = null
  let planError = null
  try {
    plan = await apiOf(run).explainQuery(run.connectionId, sql, id, run.database)
  } catch (e) {
    planError = errMessage(e)
  }
  if (run.explainId !== id) return
  Object.assign(run, { plan, planError, explaining: false, explainId: null })
}

// `sql` laid out, or — for SQL that can't be formatted — as typed, with the reason.
export async function formatSql(run, sql) {
  try {
    return { sql: await apiOf(run).formatQuery(sql), reason: null }
  } catch (e) {
    return { sql, reason: errMessage(e) }
  }
}
