import { describe, it, expect } from 'vitest'
import { resultsOf, mainResult, resultChoices } from './resultSets.js'

const answer = (statement, fields) => ({ columns: ['naïve col'], rows: [], truncated: false, elapsedMs: 4, rowsAffected: null, statement, ...fields })

describe('resultsOf', () => {
  it('gives a lone statement\'s result as the only one', () => {
    const lone = answer(0, { rows: [[7]] })
    expect(resultsOf(lone)).toEqual([lone])
  })

  it('gives every result of a script in the order it ran', () => {
    const statements = [answer(0, { rowsAffected: 3 }), answer(1, { rows: [['ü'], ['.']] })]
    expect(resultsOf({ ...statements[1], statements })).toEqual(statements)
  })
})

describe('mainResult', () => {
  it('starts on the first result set of the CALL that ends a script', () => {
    const statements = [answer(0, { rowsAffected: 1 }), answer(1, { rows: [[1]] }), answer(1, { rows: [[2], [3]] })]
    expect(mainResult({ ...statements[1], statements })).toBe(1)
  })

  it('starts on a lone statement\'s only result', () => {
    expect(mainResult(answer(0, { rows: [[1]] }))).toBe(0)
  })
})

describe('resultChoices', () => {
  it('names each statement of a script by its place in it', () => {
    const statements = [answer(0, { rows: [['a b'], ['c/d']] }), answer(1, { rows: [['é']] })]
    expect(resultChoices({ ...statements[1], statements }).map(c => c.label)).toEqual(['Statement 1: 2 rows', 'Statement 2: 1 row'])
  })

  it('tells a CALL\'s result sets apart under its one statement', () => {
    const statements = [answer(0, { rows: [[1]] }), answer(0, { rows: [] })]
    expect(resultChoices({ ...statements[0], statements }).map(c => c.label)).toEqual(['Statement 1, result 1: 1 row', 'Statement 1, result 2: 0 rows'])
  })

  it('counts the rows a statement changed', () => {
    const statements = [answer(0, { rowsAffected: 1 }), answer(1, { rowsAffected: 12 })]
    expect(resultChoices({ ...statements[1], statements }).map(c => c.label)).toEqual(['Statement 1: 1 row affected', 'Statement 2: 12 rows affected'])
  })

  it('offers each result by its index among them', () => {
    const statements = [answer(0, {}), answer(2, {}), answer(2, {})]
    expect(resultChoices({ ...statements[1], statements }).map(c => c.value)).toEqual([0, 1, 2])
  })
})
