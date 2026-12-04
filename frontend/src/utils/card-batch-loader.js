import { filterCards, sortCards } from './card-workflow.js'

export const API_BATCH_SIZE = 100
export const VISIBLE_PAGE_SIZE = 10
export const PAGES_PER_BATCH = API_BATCH_SIZE / VISIBLE_PAGE_SIZE // 10 visible pages per 100-card API batch
export const LOOKAHEAD_PAGE_THRESHOLD = 2 // Fetch next batch when within last 2 visible pages of current batch

/**
 * Determines whether the current query/filter/sort requires the complete inventory
 * to be loaded before displaying final results.
 *
 * @param {Object} options
 * @param {string} [options.searchQuery='']
 * @param {string} [options.typeFilter='']
 * @param {string} [options.sortBy='created_desc']
 * @returns {boolean}
 */
export function requiresCompleteInventory({
  searchQuery = '',
  typeFilter = '',
  sortBy = 'created_desc',
} = {}) {
  return Boolean(
    (typeof searchQuery === 'string' && searchQuery.trim() !== '') ||
      (typeof typeFilter === 'string' && typeFilter !== '') ||
      (typeof sortBy === 'string' && sortBy !== '' && sortBy !== 'created_desc')
  )
}

/**
 * Computes which 1-based API batch contains the given 1-based visible page.
 *
 * @param {number} visiblePage
 * @returns {number}
 */
export function getBatchForVisiblePage(visiblePage) {
  const safePage = Math.max(1, Number(visiblePage) || 1)
  return Math.ceil(safePage / PAGES_PER_BATCH)
}

/**
 * Merges cached batch arrays in ascending API page order without duplicate card_number entries.
 *
 * @param {Map<number, Array<Object>>} batchesMap
 * @returns {Array<Object>}
 */
export function mergeBatches(batchesMap) {
  if (!(batchesMap instanceof Map) || batchesMap.size === 0) return []
  const sortedKeys = Array.from(batchesMap.keys()).sort((a, b) => a - b)
  const seen = new Set()
  const merged = []

  for (const batchPage of sortedKeys) {
    const batch = batchesMap.get(batchPage)
    if (!Array.isArray(batch)) continue
    for (const card of batch) {
      const key = card?.card_number
      if (key !== undefined && key !== null) {
        if (seen.has(key)) continue
        seen.add(key)
      }
      merged.push(card)
    }
  }

  return merged
}

/**
 * Computes the highest API batch page to keep cached when navigating in browse mode.
 * Never discards the active batch; keeps +1 lookahead batch when within the last 2
 * visible pages of the active batch.
 *
 * @param {number} currentPage
 * @param {number} totalApiPages
 * @returns {number}
 */
export function getMaxBatchToKeep(currentPage, totalApiPages = 1) {
  const activeBatch = getBatchForVisiblePage(currentPage)
  const activeBatchEndPage = activeBatch * PAGES_PER_BATCH
  const isNearBatchEnd = currentPage >= activeBatchEndPage - (LOOKAHEAD_PAGE_THRESHOLD - 1)
  const maxKeep = isNearBatchEnd ? activeBatch + 1 : activeBatch
  return Math.min(Math.max(1, totalApiPages || 1), maxKeep)
}

/**
 * Creates a bidirectional, bounded-cache card inventory batch controller.
 * Uses only GET /api/cards?page=N&limit=100 (plus optional &status=...).
 *
 * @param {Object} options
 * @param {Function} options.fetchImpl - Fetch implementation (defaults to globalThis.fetch)
 * @param {Function} [options.onUnauthorized] - Called on HTTP 401
 * @param {Function} [options.onStateChange] - Called whenever controller state updates
 */
export function createCardBatchController({
  fetchImpl = globalThis.fetch,
  onUnauthorized,
  onStateChange,
} = {}) {
  const state = {
    batches: new Map(), // Map<number, Card[]>
    inFlightBatches: new Set(), // Set<number>
    statusFilter: '',
    searchQuery: '',
    typeFilter: '',
    sortBy: 'created_desc',
    currentPage: 1,
    totalCards: null,
    totalApiPages: 1,
    loading: false,
    batchLoading: false,
    completeInventoryLoading: false,
    error: null,
    batchError: null,
    failedBatchPage: null,
    generation: 0,
  }

  // Track active promises by `${generation}:${batchPage}` so concurrent callers await the same request
  const inFlightPromises = new Map()
  // Single-flight tracker for ensureCompleteInventory per generation
  let completeInventoryPromise = null
  let completeInventoryPromiseGen = -1

  function notify() {
    if (typeof onStateChange === 'function') {
      onStateChange(getViewState())
    }
  }

  function isCompleteInventoryLoaded() {
    if (state.totalCards === null) return false
    if (state.totalCards === 0) return state.batches.has(1)
    for (let p = 1; p <= state.totalApiPages; p += 1) {
      if (!state.batches.has(p)) return false
    }
    return true
  }

  function pruneAheadBatchesIfAllowed() {
    const needsComplete = requiresCompleteInventory({
      searchQuery: state.searchQuery,
      typeFilter: state.typeFilter,
      sortBy: state.sortBy,
    })
    if (needsComplete || state.completeInventoryLoading) {
      return false
    }

    const maxKeep = getMaxBatchToKeep(state.currentPage, state.totalApiPages)
    let pruned = false
    for (const batchPage of Array.from(state.batches.keys())) {
      if (batchPage > maxKeep) {
        state.batches.delete(batchPage)
        pruned = true
      }
    }
    return pruned
  }

  function getHighestContiguousBatch() {
    let highest = 0
    while (state.batches.has(highest + 1)) {
      highest += 1
    }
    return highest
  }

  function getViewState() {
    const rawCards = mergeBatches(state.batches)
    const needsComplete = requiresCompleteInventory({
      searchQuery: state.searchQuery,
      typeFilter: state.typeFilter,
      sortBy: state.sortBy,
    })
    const completeLoaded = isCompleteInventoryLoaded()

    const filteredCards =
      needsComplete && !completeLoaded
        ? []
        : filterCards(rawCards, state.searchQuery, state.typeFilter)
    const sortedCards =
      needsComplete && !completeLoaded
        ? []
        : sortCards(filteredCards, state.sortBy)

    const totalFilteredCount = sortedCards.length
    const totalPages = Math.max(1, Math.ceil(totalFilteredCount / VISIBLE_PAGE_SIZE))
    const safePage = Math.min(Math.max(1, state.currentPage), totalPages)
    const start = (safePage - 1) * VISIBLE_PAGE_SIZE
    const pagedCards = sortedCards.slice(start, start + VISIBLE_PAGE_SIZE)

    return {
      rawCards,
      rawCount: rawCards.length,
      filteredCards,
      sortedCards,
      pagedCards,
      totalFilteredCount,
      totalPages,
      currentPage: safePage,
      serverTotalCount: state.totalCards,
      totalApiPages: state.totalApiPages,
      loadedBatchPages: Array.from(state.batches.keys()).sort((a, b) => a - b),
      completeInventoryLoaded: completeLoaded,
      needsCompleteInventory: needsComplete,
      loading: state.loading,
      batchLoading: state.batchLoading,
      completeInventoryLoading: state.completeInventoryLoading,
      error: state.error,
      batchError: state.batchError,
      failedBatchPage: state.failedBatchPage,
      statusFilter: state.statusFilter,
      searchQuery: state.searchQuery,
      typeFilter: state.typeFilter,
      sortBy: state.sortBy,
    }
  }

  async function fetchBatch(batchPage, generationAtCall = state.generation) {
    if (generationAtCall !== state.generation) return null
    if (state.batches.has(batchPage)) {
      return state.batches.get(batchPage)
    }

    const flightKey = `${generationAtCall}:${batchPage}`
    if (inFlightPromises.has(flightKey)) {
      return inFlightPromises.get(flightKey)
    }

    const isInitialBatch = batchPage === 1 && state.batches.size === 0
    if (isInitialBatch) {
      state.loading = true
      state.error = null
    } else {
      state.batchLoading = true
    }
    state.batchError = null
    state.failedBatchPage = null
    state.inFlightBatches.add(batchPage)
    notify()

    const filterQuery = state.statusFilter
      ? `&status=${encodeURIComponent(state.statusFilter)}`
      : ''
    const url = `/api/cards?page=${batchPage}&limit=${API_BATCH_SIZE}${filterQuery}`

    const promise = (async () => {
      try {
        const response = await fetchImpl(url, {
          method: 'GET',
          credentials: 'include',
          headers: { Accept: 'application/json' },
        })

        if (generationAtCall !== state.generation) {
          return null
        }

        if (response.status === 401) {
          if (typeof onUnauthorized === 'function') {
            onUnauthorized()
          }
          return null
        }

        const json = await response.json().catch(() => null)
        if (generationAtCall !== state.generation) {
          return null
        }

        if (!response.ok || !json?.success || !json?.data) {
          const msg = json?.error || 'Failed to load cards.'
          if (isInitialBatch) {
            state.error = msg
          } else {
            state.batchError = msg
            state.failedBatchPage = batchPage
          }
          return null
        }

        const cards = Array.isArray(json.data.cards) ? json.data.cards : []
        const pagination = json.data.pagination || {}
        const apiTotal =
          typeof pagination.total === 'number' ? pagination.total : cards.length
        const apiTotalPages =
          typeof pagination.total_pages === 'number' && pagination.total_pages >= 1
            ? pagination.total_pages
            : Math.max(1, Math.ceil(apiTotal / API_BATCH_SIZE))

        state.totalCards = apiTotal
        state.totalApiPages = apiTotalPages
        state.batches.set(batchPage, cards)
        state.error = null
        state.batchError = null
        state.failedBatchPage = null
        return cards
      } catch {
        if (generationAtCall !== state.generation) {
          return null
        }
        const networkMsg =
          'Network error while loading cards. Please check your connection.'
        if (isInitialBatch) {
          state.error = networkMsg
        } else {
          state.batchError = networkMsg
          state.failedBatchPage = batchPage
        }
        return null
      } finally {
        inFlightPromises.delete(flightKey)
        state.inFlightBatches.delete(batchPage)
        if (generationAtCall === state.generation) {
          state.loading = false
          state.batchLoading = state.inFlightBatches.size > 0
          notify()
        }
      }
    })()

    inFlightPromises.set(flightKey, promise)
    return promise
  }

  async function ensureCompleteInventory(generationAtCall = state.generation) {
    if (generationAtCall !== state.generation) return false
    if (isCompleteInventoryLoaded()) {
      state.completeInventoryLoading = false
      notify()
      return true
    }

    if (completeInventoryPromise && completeInventoryPromiseGen === generationAtCall) {
      return completeInventoryPromise
    }

    state.completeInventoryLoading = true
    notify()

    completeInventoryPromiseGen = generationAtCall
    completeInventoryPromise = (async () => {
      try {
        if (!state.batches.has(1)) {
          const first = await fetchBatch(1, generationAtCall)
          if (
            generationAtCall !== state.generation ||
            first === null ||
            !requiresCompleteInventory({
              searchQuery: state.searchQuery,
              typeFilter: state.typeFilter,
              sortBy: state.sortBy,
            })
          ) {
            return false
          }
        }

        const totalApiPages = Math.max(1, state.totalApiPages)
        for (let batchPage = 2; batchPage <= totalApiPages; batchPage += 1) {
          if (
            generationAtCall !== state.generation ||
            !requiresCompleteInventory({
              searchQuery: state.searchQuery,
              typeFilter: state.typeFilter,
              sortBy: state.sortBy,
            })
          ) {
            return false
          }
          if (!state.batches.has(batchPage)) {
            const result = await fetchBatch(batchPage, generationAtCall)
            if (generationAtCall !== state.generation || result === null) {
              return false
            }
          }
        }

        return generationAtCall === state.generation && isCompleteInventoryLoaded()
      } finally {
        if (completeInventoryPromiseGen === generationAtCall) {
          completeInventoryPromise = null
          completeInventoryPromiseGen = -1
        }
        if (generationAtCall === state.generation) {
          state.completeInventoryLoading = false
          notify()
        }
      }
    })()

    return completeInventoryPromise
  }

  async function maybePrefetchNextBatch(generationAtCall = state.generation) {
    if (generationAtCall !== state.generation) return
    if (
      requiresCompleteInventory({
        searchQuery: state.searchQuery,
        typeFilter: state.typeFilter,
        sortBy: state.sortBy,
      })
    ) {
      return
    }

    const highestContiguous = getHighestContiguousBatch()
    if (highestContiguous === 0) return

    const merged = mergeBatches(state.batches)
    const loadedVisiblePages = Math.max(1, Math.ceil(merged.length / VISIBLE_PAGE_SIZE))

    if (
      state.currentPage >= loadedVisiblePages - (LOOKAHEAD_PAGE_THRESHOLD - 1) &&
      highestContiguous < state.totalApiPages
    ) {
      await fetchBatch(highestContiguous + 1, generationAtCall)
    }
  }

  async function loadInitial(statusFilter = state.statusFilter) {
    state.generation += 1
    const gen = state.generation
    state.statusFilter = statusFilter
    state.batches.clear()
    state.inFlightBatches.clear()
    state.totalCards = null
    state.totalApiPages = 1
    state.currentPage = 1
    state.error = null
    state.batchError = null
    state.failedBatchPage = null
    state.completeInventoryLoading = false

    if (
      requiresCompleteInventory({
        searchQuery: state.searchQuery,
        typeFilter: state.typeFilter,
        sortBy: state.sortBy,
      })
    ) {
      return ensureCompleteInventory(gen)
    }

    const first = await fetchBatch(1, gen)
    if (gen === state.generation && first !== null) {
      await maybePrefetchNextBatch(gen)
    }
    return first
  }

  async function setPage(nextPage) {
    const targetPage = Math.max(1, Number(nextPage) || 1)
    const gen = state.generation
    state.currentPage = targetPage

    const needsComplete = requiresCompleteInventory({
      searchQuery: state.searchQuery,
      typeFilter: state.typeFilter,
      sortBy: state.sortBy,
    })

    if (!needsComplete) {
      const targetBatch = getBatchForVisiblePage(targetPage)
      // Ensure contiguous batches up to targetBatch if jumping forward
      const clampedTargetBatch = Math.min(targetBatch, state.totalApiPages)
      for (let b = 1; b <= clampedTargetBatch; b += 1) {
        if (gen !== state.generation) return
        if (!state.batches.has(b)) {
          const res = await fetchBatch(b, gen)
          if (gen !== state.generation || res === null) return
        }
      }

      pruneAheadBatchesIfAllowed()
      notify()
      await maybePrefetchNextBatch(gen)
    } else {
      notify()
    }
  }

  async function setSearchQuery(query) {
    state.searchQuery = query
    state.currentPage = 1
    const gen = state.generation
    if (
      requiresCompleteInventory({
        searchQuery: state.searchQuery,
        typeFilter: state.typeFilter,
        sortBy: state.sortBy,
      })
    ) {
      await ensureCompleteInventory(gen)
    } else {
      state.completeInventoryLoading = false
      pruneAheadBatchesIfAllowed()
      notify()
    }
  }

  async function setTypeFilter(type) {
    state.typeFilter = type
    state.currentPage = 1
    const gen = state.generation
    if (
      requiresCompleteInventory({
        searchQuery: state.searchQuery,
        typeFilter: state.typeFilter,
        sortBy: state.sortBy,
      })
    ) {
      await ensureCompleteInventory(gen)
    } else {
      state.completeInventoryLoading = false
      pruneAheadBatchesIfAllowed()
      notify()
    }
  }

  async function setSortBy(sortBy) {
    state.sortBy = sortBy
    state.currentPage = 1
    const gen = state.generation
    if (
      requiresCompleteInventory({
        searchQuery: state.searchQuery,
        typeFilter: state.typeFilter,
        sortBy: state.sortBy,
      })
    ) {
      await ensureCompleteInventory(gen)
    } else {
      state.completeInventoryLoading = false
      pruneAheadBatchesIfAllowed()
      notify()
    }
  }

  async function setStatusFilter(newStatusFilter) {
    return loadInitial(newStatusFilter)
  }

  async function retryFailed() {
    const gen = state.generation
    if (state.error || !state.batches.has(1)) {
      return loadInitial(state.statusFilter)
    }
    if (
      requiresCompleteInventory({
        searchQuery: state.searchQuery,
        typeFilter: state.typeFilter,
        sortBy: state.sortBy,
      })
    ) {
      return ensureCompleteInventory(gen)
    }
    if (state.failedBatchPage) {
      const target = state.failedBatchPage
      state.batchError = null
      state.failedBatchPage = null
      return fetchBatch(target, gen)
    }
    return maybePrefetchNextBatch(gen)
  }

  async function refresh() {
    return loadInitial(state.statusFilter)
  }

  return {
    getViewState,
    loadInitial,
    setPage,
    setSearchQuery,
    setTypeFilter,
    setSortBy,
    setStatusFilter,
    retryFailed,
    refresh,
  }
}
