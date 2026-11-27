import { describe, expect, it } from 'vitest'

import { resolveTarget } from '../../src/target.mts'

describe('resolveTarget', () => {
  it('reads DATABASE_MIGRATOR_URL for the main database', () => {
    const env = { DATABASE_MIGRATOR_URL: 'postgresql://main', DATABASE_MIGRATOR_URL_TEST: 'postgresql://test' }

    expect(resolveTarget(false, env)).toEqual({ label: 'main', key: 'DATABASE_MIGRATOR_URL', url: 'postgresql://main' })
  })

  it('reads DATABASE_MIGRATOR_URL_TEST for the test database', () => {
    const env = { DATABASE_MIGRATOR_URL: 'postgresql://main', DATABASE_MIGRATOR_URL_TEST: 'postgresql://test' }

    expect(resolveTarget(true, env)).toEqual({ label: 'test', key: 'DATABASE_MIGRATOR_URL_TEST', url: 'postgresql://test' })
  })

  it.each([
    ['main', false, 'DATABASE_MIGRATOR_URL'],
    ['test', true, 'DATABASE_MIGRATOR_URL_TEST']
  ] as const)('names the %s variable when it is missing or empty', (_label, test, key) => {
    expect(() => resolveTarget(test, {})).toThrow(`${key} is not set.`)
    expect(() => resolveTarget(test, { [key]: '' })).toThrow(`${key} is not set.`)
  })

  it('does not take the other database as a fallback', () => {
    expect(() => resolveTarget(false, { DATABASE_MIGRATOR_URL_TEST: 'postgresql://test' })).toThrow(
      'DATABASE_MIGRATOR_URL is not set.'
    )
    expect(() => resolveTarget(true, { DATABASE_MIGRATOR_URL: 'postgresql://main' })).toThrow(
      'DATABASE_MIGRATOR_URL_TEST is not set.'
    )
  })
})
