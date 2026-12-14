// Every result a run answered with, so the grid can show any of them (#429). A script
// answers with one per statement, and a MySQL CALL with one per result set, all under
// the CALL's number; a lone statement's result stands alone.

export const resultsOf = (result) => result.statements ?? [result]

// The one the grid starts on: the first result of the script's last statement.
export function mainResult(result) {
  const all = resultsOf(result)
  return all.findIndex(r => r.statement === all.at(-1).statement)
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

export function resultChoices(result) {
  const all = resultsOf(result)
  return all.map((r, index) => {
    const siblings = all.filter(other => other.statement === r.statement)
    const place = siblings.length > 1 ? `, result ${siblings.indexOf(r) + 1}` : ''
    const count = r.rowsAffected == null ? plural(r.rows.length, 'row') : `${plural(r.rowsAffected, 'row')} affected`
    return { value: index, label: `Statement ${(r.statement ?? 0) + 1}${place}: ${count}` }
  })
}
