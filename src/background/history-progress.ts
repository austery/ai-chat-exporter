import {
  RECENT_CHATGPT_PAGE_SIZE,
  isRecentChatGptId,
  recentChatGptVersionKey,
  recentChatGptWindowStart,
  selectRecentChatGptCandidates,
  type RecentChatGptPage,
  type RecentChatGptRunStatus,
  type CatchUpRequest
} from '../core/recent-chatgpt'
import { createScheduledRunId } from '../core/scheduled-run-state'

export const HISTORY_PROGRESS_KEY = 'chatgpt-history-progress-v1'
type Candidate = { id: string; updatedAt: number }

interface PagePlan {
  id: string
  checkedAt: number
  items: Candidate[]
  size: number
  hasMore: boolean
  missingActivity: number
  partialCoverage: boolean
}

interface HistoryProgress {
  offset: number
  plan?: PagePlan
  pending: Record<string, number>
  lastRecentAt?: number
  windowGap?: boolean
}

export async function loadProgress(request?: CatchUpRequest) {
  const stored =
    await chrome.storage.local.get<Record<string, HistoryProgress>>(HISTORY_PROGRESS_KEY)
  const state = stored[HISTORY_PROGRESS_KEY] ?? { offset: 0, pending: {} }
  if (!Number.isSafeInteger(state.offset) || state.offset < 0) throw new Error('Invalid checkpoint')
  if (request?.action === 'apply') {
    const plan = state.plan
    if (
      !plan ||
      plan.id !== request.previewId ||
      !Array.isArray(plan.items) ||
      plan.items.length > RECENT_CHATGPT_PAGE_SIZE ||
      !plan.items.every(item => isRecentChatGptId(item.id) && Number.isFinite(item.updatedAt))
    )
      throw new Error('Preview required')
  }
  return state
}

/** The checkpoint never contains titles, URLs, raw provider responses or message text. */
export async function planPage(
  state: HistoryProgress,
  page: RecentChatGptPage,
  now: number,
  request?: CatchUpRequest
) {
  const applying = request?.action === 'apply'
  const prior = applying ? state.plan : undefined
  const items = page.items.slice(0, RECENT_CHATGPT_PAGE_SIZE)
  const hasMore = page.hasMore !== false || page.items.length > items.length
  if (request?.action === 'preview' && hasMore && !items.length)
    throw new Error('Empty nonterminal page')
  const ids = new Set([
    ...Object.keys(state.pending),
    ...items.map(item => item.id).filter(isRecentChatGptId)
  ])
  const completed = await chrome.storage.local.get([...ids].map(recentChatGptVersionKey))
  const version = (id: string) => completed[recentChatGptVersionKey(id)]
  const { eligible, ...counts } = selectRecentChatGptCandidates(
    items,
    hasMore,
    prior?.checkedAt ?? now,
    version,
    !!request
  )
  const missingActivity =
    prior?.missingActivity ?? items.filter(item => !Number.isFinite(item.updatedAt)).length
  if (request?.action === 'preview') {
    state.plan = {
      id: createScheduledRunId(),
      checkedAt: now,
      items: eligible,
      size: items.length,
      hasMore,
      partialCoverage: counts.partialCoverage,
      missingActivity
    }
  }
  for (const [id, stamp] of Object.entries(state.pending)) {
    const done = version(id)
    if (typeof done === 'number' && done >= stamp) delete state.pending[id]
  }
  // Check the last recent window even if the next check is a manual preview.
  // Older entries discovered only by paging were never in that window.
  if (state.lastRecentAt !== undefined) {
    const cutoff = recentChatGptWindowStart(now)
    const previousCutoff = recentChatGptWindowStart(state.lastRecentAt)
    state.windowGap ||=
      state.lastRecentAt < cutoff ||
      Object.values(state.pending).some(stamp => stamp >= previousCutoff && stamp < cutoff)
  }
  if (!request) state.lastRecentAt = now
  for (const item of eligible)
    state.pending[item.id] = Math.max(state.pending[item.id] ?? 0, item.updatedAt)
  // A bounded local inventory keeps old unresolved work. A dropped entry is a gap.
  const pendingIds = Object.keys(state.pending)
  if (pendingIds.length > 1000) {
    state.windowGap = true
    pendingIds.sort((a, b) => state.pending[a] - state.pending[b])
    for (const id of pendingIds.slice(1000)) delete state.pending[id]
  }
  const discovered = prior?.size ?? items.length
  const status: RecentChatGptRunStatus = {
    ...counts,
    partialCoverage: prior?.partialCoverage ?? counts.partialCoverage,
    checkedAt: now,
    pending: eligible.length,
    discovered,
    hasMore,
    missingActivity,
    skipped: discovered - eligible.length,
    downloaded: 0,
    failed: 0,
    ...(request ? { offset: state.offset, previewId: state.plan?.id, mode: request.action } : {})
  }
  const save = async () => {
    const remaining = Object.values(state.pending)
    status.oldestPendingAt = remaining.length ? Math.min(...remaining) : undefined
    status.windowGap = !!state.windowGap
    status.outstanding = remaining.length
    await chrome.storage.local.set({ [HISTORY_PROGRESS_KEY]: state })
  }
  await save()
  const complete = async (id: string, stamp: number) => {
    if (state.pending[id] <= stamp) delete state.pending[id]
    status.downloaded = (status.downloaded ?? 0) + 1
    await save()
  }
  const finish = async () => {
    if (!prior) return
    // Re-read durable receipts after browser completion, including a resumed download.
    const done = await chrome.storage.local.get(
      prior.items.map(item => recentChatGptVersionKey(item.id))
    )
    const pending = prior.items.filter(item => {
      const stamp = done[recentChatGptVersionKey(item.id)]
      return typeof stamp !== 'number' || stamp < item.updatedAt
    })
    if (!pending.length) {
      state.offset = prior.hasMore ? state.offset + prior.size : 0
      delete state.plan
      status.offset = state.offset
      delete status.previewId
      status.endOfList = !prior.hasMore
    }
    await save()
  }
  return { eligible, status, complete, finish, save }
}
