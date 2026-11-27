import { describe, expect, it } from 'vitest'

import { resolveAppTarget, resolveTarget } from '../../src/target.mts'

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

describe('resolveAppTarget', () => {
  const env = {
    DATABASE_URL: 'postgresql://main',
    DATABASE_URL_TEST: 'postgresql://test',
    DATABASE_MIGRATOR_URL: 'postgresql://migrator-main',
    DATABASE_MIGRATOR_URL_TEST: 'postgresql://migrator-test'
  }

  it('reads DATABASE_URL for the main database and DATABASE_URL_TEST for the test one', () => {
    expect(resolveAppTarget(false, env)).toEqual({ label: 'main', key: 'DATABASE_URL', url: 'postgresql://main' })
    expect(resolveAppTarget(true, env)).toEqual({ label: 'test', key: 'DATABASE_URL_TEST', url: 'postgresql://test' })
  })

  it.each([
    ['main', false, 'DATABASE_URL'],
    ['test', true, 'DATABASE_URL_TEST']
  ] as const)('names the %s variable when it is missing or empty', (_label, test, key) => {
    expect(() => resolveAppTarget(test, {})).toThrow(`${key} is not set.`)
    expect(() => resolveAppTarget(test, { [key]: '' })).toThrow(`${key} is not set.`)
  })

  it('never falls back to the other database, or to the migrator URL', () => {
    expect(() => resolveAppTarget(false, { DATABASE_URL_TEST: 'postgresql://test' })).toThrow('DATABASE_URL is not set.')
    expect(() => resolveAppTarget(true, { DATABASE_URL: 'postgresql://main' })).toThrow('DATABASE_URL_TEST is not set.')
    expect(() => resolveAppTarget(false, { DATABASE_MIGRATOR_URL: 'postgresql://migrator-main' })).toThrow(
      'DATABASE_URL is not set.'
    )
  })
})
