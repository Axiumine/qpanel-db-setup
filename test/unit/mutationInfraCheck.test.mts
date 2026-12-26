import { afterEach, describe, expect, it, vi } from 'vitest'

import type { main } from '../../scripts/mutation-infra.mjs'

// The entry point is run in this process, with the check it calls mocked (the check has mutationInfra.test.mts): a child
// process would add nothing to the coverage.
const check = vi.hoisted(() => vi.fn<typeof main>())

vi.mock('../../scripts/mutation-infra.mjs', () => ({ main: check }))

describe('mutation-infra-check', () => {
  const argv = process.argv
  const exitCode = process.exitCode

  afterEach(() => {
    process.argv = argv
    process.exitCode = exitCode
  })

  it('hands the check its arguments and leaves what it answers as the exit code', async () => {
    process.argv = ['node', 'mutation-infra-check.mjs', 'report.json', 'second']
    check.mockReturnValue(1)
    vi.resetModules()

    await import('../../scripts/mutation-infra-check.mjs')

    expect(check).toHaveBeenCalledExactlyOnceWith(['report.json', 'second'])
    expect(process.exitCode).toBe(1)
  })
})
