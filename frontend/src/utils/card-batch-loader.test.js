import { describe, it } from 'node:test'
import assert from 'node:assert'
import {
  API_BATCH_SIZE,
  VISIBLE_PAGE_SIZE,
  createCardBatchController,
  mergeBatches,
  getMaxBatchToKeep,
  requiresCompleteInventory,
} from './card-batch-loader.js'
import { getPaginationItems } from './card-workflow.js'

/**
 * Helper to generate synthetic inventory cards ordered newest-first (card_number DESC),
 * matching the Worker GET /api/cards SQL ordering.
 */
function makeInventory(totalCount, { status = 'active' } = {}) {
  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0)
  const cards = []
  for (let i = totalCount; i >= 1; i -= 1) {
    const qrType =
      i % 4 === 0
        ? 'all_in_one'
        : i % 3 === 0
        ? 'instagram'
        : i % 2 === 0
        ? 'whatsapp'
        : 'google_review'
    cards.push({
      card_number: i,
      formatted_card_number: String(i).padStart(3, '0'),
      business_name: `Business ${String(i).padStart(3, '0')}`,
      location: i === 12 ? 'Downtown Special' : `City ${i}`,
      status,
      qr_type: qrType,
      created_at: new Date(baseMs + i * 60_000).toISOString(),
      total_scans: i,
    })
  }
  return cards
}

function makePaginatedFetch(datasetsByStatus) {
  const calls = []

  const fetchImpl = async (url) => {
    calls.push(url)
    const parsed = new URL(url, 'https://tapme.local')
    const page = Math.max(1, parseInt(parsed.searchParams.get('page') || '1', 10))
    const limit = Math.min(
      100,
      Math.max(1, parseInt(parsed.searchParams.get('limit') || '100', 10))
    )
    const status = parsed.searchParams.get('status') || ''

    const dataset = datasetsByStatus[status] || []
    const total = dataset.length
    const totalPages = Math.max(1, Math.ceil(total / limit))
    const start = (page - 1) * limit
    const slice = dataset.slice(start, start + limit)

    return {
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          cards: slice,
          pagination: {
            page,
            limit,
            total,
            total_pages: totalPages,
          },
        },
      }),
    }
  }

  return { fetchImpl, calls }
}

describe('TapMe — Bidirectional Batch Loading & Complete Inventory Pagination', () => {
  it('1. performs initial fetch of 100 cards using page=1&limit=100 and displays 10 per page', async () => {
    const inventory = makeInventory(250)
    const { fetchImpl, calls } = makePaginatedFetch({ '': inventory })
    const controller = createCardBatchController({ fetchImpl })

    await controller.loadInitial('')
    const state = controller.getViewState()

    assert.deepStrictEqual(calls, ['/api/cards?page=1&limit=100'])
    assert.strictEqual(state.rawCount, API_BATCH_SIZE)
    assert.strictEqual(state.pagedCards.length, VISIBLE_PAGE_SIZE)
    assert.strictEqual(state.pagedCards[0].card_number, 250)
    assert.strictEqual(state.pagedCards[9].card_number, 241)
    assert.strictEqual(state.currentPage, 1)
    assert.strictEqual(state.totalPages, 10)
    assert.strictEqual(state.serverTotalCount, 250)
  })

  it('2. automatically loads the second 100-card batch when approaching the last two visible pages', async () => {
    const inventory = makeInventory(250)
    const { fetchImpl, calls } = makePaginatedFetch({ '': inventory })
    const controller = createCardBatchController({ fetchImpl })

    await controller.loadInitial('')
    assert.deepStrictEqual(controller.getViewState().loadedBatchPages, [1])

    // Page 8 does not trigger batch 2 yet
    await controller.setPage(8)
    assert.deepStrictEqual(calls, ['/api/cards?page=1&limit=100'])
    assert.deepStrictEqual(controller.getViewState().loadedBatchPages, [1])

    // Page 9 (second-to-last visible page of batch 1) triggers batch 2
    await controller.setPage(9)
    const state = controller.getViewState()
    assert.deepStrictEqual(calls, [
      '/api/cards?page=1&limit=100',
      '/api/cards?page=2&limit=100',
    ])
    assert.deepStrictEqual(state.loadedBatchPages, [1, 2])
    assert.strictEqual(state.rawCount, 200)
    assert.strictEqual(state.totalPages, 20)
  })

  it('3 & 4. automatically loads further batches and expands numbered pagination after each batch', async () => {
    const inventory = makeInventory(245)
    const { fetchImpl, calls } = makePaginatedFetch({ '': inventory })
    const controller = createCardBatchController({ fetchImpl })

    await controller.loadInitial('')
    let state = controller.getViewState()
    assert.strictEqual(state.totalPages, 10)
    assert.deepStrictEqual(getPaginationItems(state.currentPage, state.totalPages), [
      1,
      2,
      3,
      4,
      '...',
      10,
    ])

    await controller.setPage(9)
    state = controller.getViewState()
    assert.strictEqual(state.totalPages, 20)
    assert.deepStrictEqual(getPaginationItems(state.currentPage, state.totalPages), [
      1,
      '...',
      8,
      9,
      10,
      '...',
      20,
    ])

    await controller.setPage(19)
    state = controller.getViewState()
    assert.deepStrictEqual(calls, [
      '/api/cards?page=1&limit=100',
      '/api/cards?page=2&limit=100',
      '/api/cards?page=3&limit=100',
    ])
    assert.strictEqual(state.rawCount, 245)
    assert.strictEqual(state.totalPages, 25)
    assert.deepStrictEqual(getPaginationItems(25, state.totalPages), [
      1,
      '...',
      22,
      23,
      24,
      25,
    ])

    await controller.setPage(25)
    assert.strictEqual(controller.getViewState().pagedCards.length, 5)
    assert.strictEqual(controller.getViewState().pagedCards[4].card_number, 1)
  })

  it('5 & 6. supports backward navigation to batch 1 and reuses cached batches without refetching', async () => {
    const inventory = makeInventory(250)
    const { fetchImpl, calls } = makePaginatedFetch({ '': inventory })
    const controller = createCardBatchController({ fetchImpl })

    await controller.loadInitial('')
    await controller.setPage(9) // loads batch 2
    await controller.setPage(15) // inside batch 2

    const callsBeforeBack = calls.length
    assert.strictEqual(callsBeforeBack, 2)

    // Navigate back to page 1 (batch 1 is already cached)
    await controller.setPage(1)
    const state = controller.getViewState()
    assert.strictEqual(calls.length, callsBeforeBack) // zero extra requests
    assert.strictEqual(state.currentPage, 1)
    assert.strictEqual(state.pagedCards[0].card_number, 250)
    assert.strictEqual(state.pagedCards[9].card_number, 241)
  })

  it('7. discards ahead batches when returning to an earlier batch and refetches when moving forward again', async () => {
    const inventory = makeInventory(300)
    const { fetchImpl, calls } = makePaginatedFetch({ '': inventory })
    const controller = createCardBatchController({ fetchImpl })

    await controller.loadInitial('')
    await controller.setPage(9) // loads batch 2
    await controller.setPage(19) // loads batch 3
    assert.deepStrictEqual(controller.getViewState().loadedBatchPages, [1, 2, 3])

    // Return to page 3 (batch 1, not near end) -> batches 2 and 3 discarded, batch 1 preserved
    await controller.setPage(3)
    let state = controller.getViewState()
    assert.deepStrictEqual(state.loadedBatchPages, [1])
    assert.strictEqual(state.currentPage, 3)
    assert.strictEqual(state.totalPages, 10)
    assert.strictEqual(getMaxBatchToKeep(3, 3), 1)

    // Move forward again to page 9 -> batch 2 is refetched
    await controller.setPage(9)
    state = controller.getViewState()
    assert.deepStrictEqual(state.loadedBatchPages, [1, 2])
    assert.strictEqual(calls.length, 4)
    assert.strictEqual(calls[3], '/api/cards?page=2&limit=100')
  })

  it('8. prevents duplicate records when merging batches', () => {
    const batches = new Map([
      [1, [{ card_number: 10 }, { card_number: 9 }, { card_number: 8 }]],
      [2, [{ card_number: 8 }, { card_number: 7 }, { card_number: 6 }]],
    ])
    const merged = mergeBatches(batches)
    assert.deepStrictEqual(
      merged.map((c) => c.card_number),
      [10, 9, 8, 7, 6]
    )
  })

  it('9. loads all remaining batches on search, suppresses incomplete results while loading, and finds cards beyond first 100', async () => {
    const inventory = makeInventory(250)
    let resolveBatch2
    const batch2Gate = new Promise((resolve) => {
      resolveBatch2 = resolve
    })

    const fetchImpl = async (url) => {
      const parsed = new URL(url, 'https://tapme.local')
      const page = parseInt(parsed.searchParams.get('page') || '1', 10)
      if (page === 2) {
        await batch2Gate
      }
      const start = (page - 1) * 100
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            cards: inventory.slice(start, start + 100),
            pagination: { page, limit: 100, total: 250, total_pages: 3 },
          },
        }),
      }
    }

    const controller = createCardBatchController({ fetchImpl })
    await controller.loadInitial('')

    // Card #12 ("Downtown Special") is in batch 3 (beyond first 100)
    const searchPromise = controller.setSearchQuery('Downtown Special')
    const midState = controller.getViewState()
    assert.strictEqual(midState.completeInventoryLoading, true)
    // Incomplete results must NOT be displayed as final
    assert.deepStrictEqual(midState.pagedCards, [])

    resolveBatch2()
    await searchPromise

    const doneState = controller.getViewState()
    assert.strictEqual(doneState.completeInventoryLoading, false)
    assert.strictEqual(doneState.completeInventoryLoaded, true)
    assert.strictEqual(doneState.totalFilteredCount, 1)
    assert.strictEqual(doneState.pagedCards[0].card_number, 12)
  })

  it('10. oldest-first sorting identifies the genuinely oldest card across the complete inventory', async () => {
    const inventory = makeInventory(250)
    const { fetchImpl } = makePaginatedFetch({ '': inventory })
    const controller = createCardBatchController({ fetchImpl })

    await controller.loadInitial('')
    assert.strictEqual(requiresCompleteInventory({ sortBy: 'created_asc' }), true)

    await controller.setSortBy('created_asc')
    const state = controller.getViewState()
    assert.strictEqual(state.completeInventoryLoaded, true)
    assert.strictEqual(state.rawCount, 250)
    // Card #1 is the genuinely oldest card (in batch 3), not card #151 from batch 1
    assert.strictEqual(state.pagedCards[0].card_number, 1)
  })

  it('11. type filtering covers the complete inventory beyond the first 100', async () => {
    const inventory = makeInventory(250)
    const { fetchImpl } = makePaginatedFetch({ '': inventory })
    const controller = createCardBatchController({ fetchImpl })

    await controller.loadInitial('')
    await controller.setTypeFilter('all_in_one')

    const state = controller.getViewState()
    assert.strictEqual(state.completeInventoryLoaded, true)
    // Every multiple of 4 in 1..250 -> 62 cards
    assert.strictEqual(state.totalFilteredCount, 62)
    assert.strictEqual(state.totalPages, 7)
  })

  it('12. status filter changes reset loaded batches and reload for the new status', async () => {
    const activeCards = makeInventory(120, { status: 'active' })
    const archivedCards = makeInventory(15, { status: 'archived' })
    const { fetchImpl, calls } = makePaginatedFetch({
      '': activeCards,
      archived: archivedCards,
    })
    const controller = createCardBatchController({ fetchImpl })

    await controller.loadInitial('')
    await controller.setPage(9) // loads batch 2
    assert.strictEqual(controller.getViewState().rawCount, 120)

    await controller.setStatusFilter('archived')
    const state = controller.getViewState()
    assert.strictEqual(calls.at(-1), '/api/cards?page=1&limit=100&status=archived')
    assert.strictEqual(state.statusFilter, 'archived')
    assert.strictEqual(state.rawCount, 15)
    assert.strictEqual(state.currentPage, 1)
    assert.strictEqual(state.totalPages, 2)
  })

  it('13. handles failed batch requests and recovers cleanly on retry without losing cached batches', async () => {
    const inventory = makeInventory(250)
    let failBatch2 = true
    const fetchImpl = async (url) => {
      const parsed = new URL(url, 'https://tapme.local')
      const page = parseInt(parsed.searchParams.get('page') || '1', 10)
      if (page === 2 && failBatch2) {
        return {
          ok: false,
          status: 500,
          json: async () => ({ success: false, error: 'Temporary D1 timeout' }),
        }
      }
      const start = (page - 1) * 100
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            cards: inventory.slice(start, start + 100),
            pagination: { page, limit: 100, total: 250, total_pages: 3 },
          },
        }),
      }
    }

    const controller = createCardBatchController({ fetchImpl })
    await controller.loadInitial('')
    await controller.setPage(9)

    let state = controller.getViewState()
    assert.strictEqual(state.batchError, 'Temporary D1 timeout')
    assert.strictEqual(state.failedBatchPage, 2)
    assert.strictEqual(state.rawCount, 100) // batch 1 preserved

    failBatch2 = false
    await controller.retryFailed()
    state = controller.getViewState()
    assert.strictEqual(state.batchError, null)
    assert.strictEqual(state.rawCount, 200)
    assert.strictEqual(state.totalPages, 20)
  })

  it('14. protects against concurrent duplicate batch requests during rapid navigation', async () => {
    const inventory = makeInventory(250)
    let batch2Count = 0
    let resolveBatch2
    const gate = new Promise((r) => {
      resolveBatch2 = r
    })

    const fetchImpl = async (url) => {
      const parsed = new URL(url, 'https://tapme.local')
      const page = parseInt(parsed.searchParams.get('page') || '1', 10)
      if (page === 2) {
        batch2Count += 1
        await gate
      }
      const start = (page - 1) * 100
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            cards: inventory.slice(start, start + 100),
            pagination: { page, limit: 100, total: 250, total_pages: 3 },
          },
        }),
      }
    }

    const controller = createCardBatchController({ fetchImpl })
    await controller.loadInitial('')

    const p1 = controller.setPage(9)
    const p2 = controller.setPage(10)
    resolveBatch2()
    await Promise.all([p1, p2])

    assert.strictEqual(batch2Count, 1)
    assert.strictEqual(controller.getViewState().rawCount, 200)
  })

  it('15. ignores stale responses after status filter changes', async () => {
    const allCards = makeInventory(150, { status: 'active' })
    const inactiveCards = makeInventory(5, { status: 'inactive' })

    let resolveSlowAllBatch2
    const slowGate = new Promise((r) => {
      resolveSlowAllBatch2 = r
    })

    const fetchImpl = async (url) => {
      const parsed = new URL(url, 'https://tapme.local')
      const page = parseInt(parsed.searchParams.get('page') || '1', 10)
      const status = parsed.searchParams.get('status') || ''

      if (status === '' && page === 2) {
        await slowGate
      }

      const dataset = status === 'inactive' ? inactiveCards : allCards
      const start = (page - 1) * 100
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            cards: dataset.slice(start, start + 100),
            pagination: {
              page,
              limit: 100,
              total: dataset.length,
              total_pages: Math.max(1, Math.ceil(dataset.length / 100)),
            },
          },
        }),
      }
    }

    const controller = createCardBatchController({ fetchImpl })
    await controller.loadInitial('')

    // Trigger slow batch 2 for '' status, then immediately switch to 'inactive'
    const slowPage9 = controller.setPage(9)
    await controller.setStatusFilter('inactive')

    resolveSlowAllBatch2()
    await slowPage9

    const state = controller.getViewState()
    assert.strictEqual(state.statusFilter, 'inactive')
    assert.strictEqual(state.rawCount, 5)
    assert.strictEqual(state.pagedCards[0].status, 'inactive')
  })

  it('16. handles empty inventory and final partial batches accurately', async () => {
    const emptyFetch = makePaginatedFetch({ '': [] })
    const emptyController = createCardBatchController({
      fetchImpl: emptyFetch.fetchImpl,
    })
    await emptyController.loadInitial('')
    const emptyState = emptyController.getViewState()
    assert.strictEqual(emptyState.rawCount, 0)
    assert.strictEqual(emptyState.totalPages, 1)
    assert.strictEqual(emptyState.pagedCards.length, 0)
    assert.strictEqual(emptyState.completeInventoryLoaded, true)

    const partialInventory = makeInventory(103)
    const partialFetch = makePaginatedFetch({ '': partialInventory })
    const partialController = createCardBatchController({
      fetchImpl: partialFetch.fetchImpl,
    })
    await partialController.loadInitial('')
    await partialController.setPage(9)
    await partialController.setPage(11)
    const partialState = partialController.getViewState()
    assert.strictEqual(partialState.rawCount, 103)
    assert.strictEqual(partialState.totalPages, 11)
    assert.strictEqual(partialState.pagedCards.length, 3)
  })

  it('17. refreshes cleanly when new cards are created or existing cards change status', async () => {
    let inventory = makeInventory(100, { status: 'active' })
    const fetchImpl = async (url) => {
      const parsed = new URL(url, 'https://tapme.local')
      const page = parseInt(parsed.searchParams.get('page') || '1', 10)
      const start = (page - 1) * 100
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            cards: inventory.slice(start, start + 100),
            pagination: {
              page,
              limit: 100,
              total: inventory.length,
              total_pages: Math.max(1, Math.ceil(inventory.length / 100)),
            },
          },
        }),
      }
    }

    const controller = createCardBatchController({ fetchImpl })
    await controller.loadInitial('')
    assert.strictEqual(controller.getViewState().pagedCards[0].card_number, 100)

    // Simulate creating card #101 and deactivating card #100
    inventory = makeInventory(101, { status: 'active' })
    inventory[1] = { ...inventory[1], status: 'inactive' }

    await controller.refresh()
    const refreshed = controller.getViewState()
    assert.strictEqual(refreshed.serverTotalCount, 101)
    assert.strictEqual(refreshed.pagedCards[0].card_number, 101)
    assert.strictEqual(refreshed.pagedCards[1].status, 'inactive')
  })
})
