import { afterAll, beforeAll } from 'vitest'

import { claimDatabase } from './workerDatabase.mts'

// Mutation runs only (vitest.mutation.config.mts): each test file gets a database of its own for as long as it runs
// (workerDatabase.mts). Registered before the file's own hooks, so it runs before its `beforeAll` and after its `afterAll`.

let release: (() => Promise<void>) | undefined

beforeAll(async () => {
  release = await claimDatabase()
})

afterAll(async () => {
  await release?.()
  release = undefined
})
