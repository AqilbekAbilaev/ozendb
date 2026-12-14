import { describe, it, expect, vi, beforeEach } from 'vitest'

const runQuery = vi.fn()
const cancelQuery = vi.fn()
const explainQuery = vi.fn()
const formatQuery = vi.fn()
const beginTransaction = vi.fn()
const commitTransaction = vi.fn()
const rollbackTransaction = vi.fn()
vi.mock('../../postgresql/api/queries', () => ({ runQuery, cancelQuery, explainQuery, formatQuery, beginTransaction, commitTransaction, rollbackTransaction }))
const pushHistory = vi.fn()
vi.mock('../api/library', () => ({ pushHistory }))

const { runSql, cancelSql, explainSql, formatSql, endTransaction, abandonTransaction, createSqlRun, showResult } = await import('./runSql.js')

const newRun = (over = {}) => ({ ...createSqlRun('postgresql', 'c1'), ...over })

beforeEach(() => {
  vi.resetAllMocks()
  pushHistory.mockResolvedValue(null)
})

describe('createSqlRun', () => {
  it('defaults to no database override, and carries one when given', () => {
    expect(createSqlRun('postgresql', 'c1').database).toBe(null)
    expect(createSqlRun('postgresql', 'c1', 'otherdb').database).toBe('otherdb')
  })
})

describe('runSql', () => {
  it('forwards the run\'s database override to runQuery/beginTransaction/explainQuery', async () => {
    runQuery.mockResolvedValue({ columns: [], rows: [], truncated: false, elapsedMs: 1 })
    explainQuery.mockResolvedValue([])
    const t = newRun({ database: 'otherdb', txn: 'manual' })

    await runSql(t, 'SELECT 1')
    expect(beginTransaction).toHaveBeenCalledWith('c1', expect.any(String), 'otherdb')
    expect(runQuery).toHaveBeenCalledWith('c1', 'SELECT 1', expect.any(String), t.txId, 'otherdb')

    await explainSql(t, 'SELECT 1')
    expect(explainQuery).toHaveBeenCalledWith('c1', 'SELECT 1', expect.any(String), 'otherdb')
  })

  it('keeps the result on the tab', async () => {
    const result = { columns: ['?column?'], rows: [[1]], truncated: false, elapsedMs: 2 }
    runQuery.mockResolvedValue(result)
    const t = newRun({ error: 'old' })

    await runSql(t, 'SELECT 1')

    expect(runQuery).toHaveBeenCalledWith('c1', 'SELECT 1', expect.any(String), null, null)
    expect(t).toMatchObject({ result, error: null, running: false })
  })

  it('selects nothing in a fresh result, or once a run fails', async () => {
    runQuery.mockResolvedValue({ columns: ['n'], rows: [[1], [2]], truncated: false, elapsedMs: 1 })
    const t = newRun()
    t.selection.selectedRow = 1
    await runSql(t, 'SELECT 1')
    expect(t.selection.selectedRow).toBe(-1)
    t.selection.selectedRow = 0
    runQuery.mockRejectedValue({ code: 'postgres', message: 'nope' })
    await runSql(t, 'SELECT 1')
    expect(t.selection.selectedRow).toBe(-1)
  })

  it('adds the SQL it ran to the connection\'s history, but not a failed run', async () => {
    runQuery.mockResolvedValueOnce({ columns: [], rows: [], truncated: false, elapsedMs: 1 })
    await runSql(newRun(), 'SELECT 2')
    expect(pushHistory).toHaveBeenCalledWith('c1', 'SELECT 2')

    runQuery.mockRejectedValueOnce({ code: 'command', message: 'nope' })
    await runSql(newRun(), 'SELECT 1')
    expect(pushHistory).toHaveBeenCalledTimes(1)
  })

  it('keeps the error, and drops the previous result', async () => {
    runQuery.mockRejectedValue({ code: 'command', message: 'syntax error at or near "SELEC"' })
    const t = newRun({ result: { columns: [], rows: [] } })

    await runSql(t, 'SELECT 1')

    expect(t).toMatchObject({ result: null, error: 'syntax error at or near "SELEC"', running: false })
  })

  it('runs just the given SQL when a selection is passed', async () => {
    runQuery.mockResolvedValue({ columns: [], rows: [], truncated: false, elapsedMs: 1 })
    await runSql(newRun(), 'SELECT 2')
    expect(runQuery).toHaveBeenCalledWith('c1', 'SELECT 2', expect.any(String), null, null)
  })

  it('logs each run for the Messages tab', async () => {
    const t = newRun()
    runQuery.mockResolvedValueOnce({ columns: ['a'], rows: [[1], [2]], truncated: false, elapsedMs: 4 })
    await runSql(t, 'SELECT 1')
    runQuery.mockRejectedValueOnce({ code: 'command', message: 'boom' })
    await runSql(t, 'SELECT 1')
    expect(t.messages.map(m => [m.ok, m.text, m.ms])).toEqual([[true, 'SELECT 2', 4], [false, 'boom', undefined]])
  })

  it('logs how many rows a statement changed', async () => {
    const t = newRun()
    runQuery.mockResolvedValueOnce({ columns: [], rows: [], truncated: false, elapsedMs: 2, rowsAffected: 1 })
    await runSql(t, 'SELECT 1')
    runQuery.mockResolvedValueOnce({ columns: [], rows: [], truncated: false, elapsedMs: 2, rowsAffected: 3 })
    await runSql(t, 'SELECT 1')
    expect(t.messages.map(m => m.text)).toEqual(['1 row affected', '3 rows affected'])
  })

  it('logs a line for each statement of a script and keeps the last one\'s result', async () => {
    const statements = [
      { columns: [], rows: [], truncated: false, elapsedMs: 3, rowsAffected: 2 },
      { columns: ['Straße ü'], rows: [[1]], truncated: false, elapsedMs: 5, rowsAffected: null },
    ]
    runQuery.mockResolvedValueOnce({ ...statements[1], statements })
    const t = newRun()
    await runSql(t, 'UPDATE t SET a = 1; SELECT 1')
    expect(t.messages.map(m => [m.text, m.ms])).toEqual([['2 rows affected', 3], ['SELECT 1', 5]])
    expect(t.result.rows).toEqual([[1]])
  })

  it('shows the first result set of the CALL that ends a script', async () => {
    const statements = [
      { columns: [], rows: [], truncated: false, elapsedMs: 3, rowsAffected: 2, statement: 0 },
      { columns: ['Straße ü'], rows: [[1]], truncated: false, elapsedMs: 5, rowsAffected: null, statement: 1 },
      { columns: ['a.b'], rows: [[2]], truncated: false, elapsedMs: 5, rowsAffected: null, statement: 1 },
    ]
    runQuery.mockResolvedValueOnce({ ...statements[1], statements })
    const t = newRun({ shown: 2 })
    await runSql(t, 'UPDATE t SET a = 1; CALL p()')
    expect(t.shown).toBe(1)
  })

  it('cancels the run in flight by its id, and does nothing once it has ended', async () => {
    let finish
    runQuery.mockImplementation(() => new Promise((resolve, reject) => { finish = reject }))
    const t = newRun()
    const running = runSql(t, 'SELECT 1')
    const runId = runQuery.mock.calls[0][2]
    await cancelSql(t)
    expect(cancelQuery).toHaveBeenCalledWith('c1', runId)
    finish({ code: 'cancelled', message: 'The query was cancelled.' })
    await running
    expect(t).toMatchObject({ running: false, error: 'The query was cancelled.' })

    cancelQuery.mockClear()
    await cancelSql(t)
    expect(cancelQuery).not.toHaveBeenCalled()
  })

  it('ignores a run while one is in flight', async () => {
    await runSql(newRun({ running: true }), 'SELECT 1')
    expect(runQuery).not.toHaveBeenCalled()
  })

  it('cancels an Explain in flight by its own id, and does nothing once it has ended', async () => {
    let finish
    explainQuery.mockImplementation(() => new Promise((resolve, reject) => { finish = reject }))
    const t = newRun()
    const explaining = explainSql(t, 'SELECT pg_sleep(30)')
    const explainId = explainQuery.mock.calls[0][2]
    await cancelSql(t)
    expect(cancelQuery.mock.calls).toEqual([['c1', explainId]])
    finish({ code: 'cancelled', message: 'The query was cancelled.' })
    await explaining
    expect(t).toMatchObject({ explaining: false, explainId: null, planError: 'The query was cancelled.' })

    cancelQuery.mockClear()
    await cancelSql(t)
    expect(cancelQuery).not.toHaveBeenCalled()
  })

  it('cancels a run and an Explain in flight together', async () => {
    runQuery.mockReturnValue(new Promise(() => {}))
    explainQuery.mockReturnValue(new Promise(() => {}))
    const t = newRun()
    runSql(t, 'SELECT 1')
    explainSql(t, 'SELECT 2')
    await cancelSql(t)
    expect(cancelQuery.mock.calls).toEqual([['c1', runQuery.mock.calls[0][2]], ['c1', explainQuery.mock.calls[0][2]]])
  })

  it('lets a newer Explain replace an older one still in flight, which then changes nothing', async () => {
    const finish = []
    explainQuery.mockImplementation(() => new Promise((resolve, reject) => { finish.push({ resolve, reject }) }))
    const t = newRun()
    const older = explainSql(t, 'SELECT 1')
    const newer = explainSql(t, 'SELECT 2')
    const newerId = explainQuery.mock.calls[1][2]
    finish[0].resolve(['older plan'])
    await older
    expect(t).toMatchObject({ explaining: true, explainId: newerId, plan: null })
    await cancelSql(t)
    expect(cancelQuery.mock.calls).toEqual([['c1', newerId]])
    finish[1].resolve(['newer plan'])
    await newer
    expect(t).toMatchObject({ explaining: false, explainId: null, plan: ['newer plan'] })
  })

  it('keeps the newer Explain\'s plan when an older one fails after it', async () => {
    const finish = []
    explainQuery.mockImplementation(() => new Promise((resolve, reject) => { finish.push({ resolve, reject }) }))
    const t = newRun()
    const older = explainSql(t, 'SELECT 1')
    const newer = explainSql(t, 'SELECT 2')
    finish[1].resolve(['newer plan'])
    await newer
    finish[0].reject({ code: 'cancelled', message: 'The query was cancelled.' })
    await older
    expect(t).toMatchObject({ explaining: false, plan: ['newer plan'], planError: null })
  })

  it('keeps a plan on the tab, or the reason there isn\'t one', async () => {
    const t = newRun({ plan: 'old' })
    explainQuery.mockResolvedValueOnce([{ Plan: {} }])
    await explainSql(t, 'SELECT 2')
    expect(explainQuery).toHaveBeenCalledWith('c1', 'SELECT 2', expect.any(String), null)
    expect(t).toMatchObject({ plan: [{ Plan: {} }], planError: null, explaining: false })

    explainQuery.mockRejectedValueOnce({ code: 'command', message: 'syntax error' })
    await explainSql(t, 'SELECT 1')
    expect(t).toMatchObject({ plan: null, planError: 'syntax error', explaining: false })
  })
})

describe('formatSql', () => {
  it('gives the SQL laid out', async () => {
    formatQuery.mockResolvedValue('SELECT\n  1;')
    expect(await formatSql(newRun(), 'select 1')).toEqual({ sql: 'SELECT\n  1;', reason: null })
    expect(formatQuery).toHaveBeenCalledWith('select 1')
  })

  it('gives SQL it cannot format back as typed, and says why', async () => {
    formatQuery.mockRejectedValue({ code: 'sql', message: 'SQL with comments isn\'t formatted' })
    expect(await formatSql(newRun(), 'select 1 -- x')).toEqual({ sql: 'select 1 -- x', reason: 'SQL with comments isn\'t formatted' })
  })
})

describe('Manual transactions', () => {
  const ok = { columns: [], rows: [], truncated: false, elapsedMs: 1, rowsAffected: 1 }

  it('begins one on the first run and runs every run in it until it ends', async () => {
    runQuery.mockResolvedValue(ok)
    const t = newRun({ txn: 'manual' })
    await runSql(t, 'SELECT 1')
    await runSql(t, 'SELECT 1')
    expect(beginTransaction).toHaveBeenCalledTimes(1)
    const txId = beginTransaction.mock.calls[0][1]
    expect(beginTransaction).toHaveBeenCalledWith('c1', txId, null)
    expect(runQuery.mock.calls.map(c => c[3])).toEqual([txId, txId])
    expect(t.txId).toBe(txId)

    await endTransaction(t, true)
    expect(commitTransaction).toHaveBeenCalledWith(txId)
    expect(t.txId).toBeNull()
    expect(t.messages.at(-1)).toMatchObject({ ok: true, text: 'COMMIT' })

    await runSql(t, 'SELECT 1')
    await endTransaction(t, false)
    expect(beginTransaction).toHaveBeenCalledTimes(2)
    expect(rollbackTransaction).toHaveBeenCalledWith(beginTransaction.mock.calls[1][1])
    expect(t.messages.at(-1)).toMatchObject({ ok: true, text: 'ROLLBACK' })
  })

  it('reports a commit that failed, and the transaction is over either way', async () => {
    runQuery.mockResolvedValue(ok)
    commitTransaction.mockRejectedValue({ code: 'validation', message: 'nothing was committed' })
    const t = newRun({ txn: 'manual' })
    await runSql(t, 'SELECT 1')
    await endTransaction(t, true)
    expect(t.txId).toBeNull()
    expect(t.messages.at(-1)).toMatchObject({ ok: false, text: 'nothing was committed' })
  })

  it('does not run when the transaction could not begin', async () => {
    beginTransaction.mockRejectedValue({ code: 'connection', message: 'no route' })
    const t = newRun({ txn: 'manual' })
    await runSql(t, 'SELECT 1')
    expect(runQuery).not.toHaveBeenCalled()
    expect(t).toMatchObject({ error: 'no route', running: false })
    expect(t.txId).toBeFalsy()
  })

  it('auto-commit runs outside any transaction', async () => {
    runQuery.mockResolvedValue(ok)
    await runSql(newRun(), 'SELECT 1')
    expect(beginTransaction).not.toHaveBeenCalled()
    expect(runQuery.mock.calls[0][3]).toBeNull()
  })

  it('rolls back an open transaction when its tab goes away', async () => {
    runQuery.mockResolvedValue(ok)
    const t = newRun({ txn: 'manual' })
    expect(await abandonTransaction(t)).toBe(false)
    await runSql(t, 'SELECT 1')
    const txId = t.txId
    expect(await abandonTransaction(t)).toBe(true)
    expect(rollbackTransaction).toHaveBeenCalledWith(txId)
  })
})

describe('showResult', () => {
  it('shows another result of the run with nothing selected in it', () => {
    const t = newRun({ shown: 0 })
    t.selection.selectedRow = 3
    showResult(t, 2)
    expect([t.shown, t.selection.selectedRow]).toEqual([2, -1])
  })
})
