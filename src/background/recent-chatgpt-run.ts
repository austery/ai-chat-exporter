import { isTranscriptVerified } from '../core/conversation-integrity'
import { hasUsableConversation } from '../core/bulk-conversation'
import { conversationToMarkdown } from '../core/export-markdown'
import { mergeExtensionSettings, type SettingsStorage } from '../core/types'
import { textToDataUrl } from '../core/download-url'
import {
  RECENT_CHATGPT_CONSECUTIVE_FAILURE_LIMIT,
  RECENT_CHATGPT_MANUAL_MAX_PAGES,
  recentChatGptMaxPerRun,
  RECENT_CHATGPT_PAGE_SIZE,
  RECENT_CHATGPT_SCHEDULE_KEY,
  RECENT_CHATGPT_STAGING_FOLDER,
  isRecentChatGptId,
  recentChatGptVersionKey,
  recentChatGptWindowStart,
  selectRecentChatGptCandidates,
  type RecentChatGptPage,
  type RecentChatGptRestriction,
  type RecentChatGptScheduleState
} from '../core/recent-chatgpt'
import {
  PLATFORM_URLS,
  ScheduledRequestPacer,
  type ScheduledRunBudget,
  isExportCancelledError,
  isLikelyProviderLoginUrl,
  throwIfExportCancelled
} from '../core/scheduled-export'
import { isoTimestamp } from '../core/transcript-metadata'
import type {
  Conversation,
  ConversationListItem,
  ScheduledExportFailureReason,
  ScheduledExportSettings
} from '../core/types'
import { downloadAndWait } from '../platform/download-completion'
import {
  RecentChatGptStagingPathError,
  completePendingDownload,
  retainPendingDownload
} from '../platform/pending-downloads'
import {
  registerScheduledRunDownload,
  registerScheduledRunTab,
  releaseScheduledRunResource
} from '../platform/scheduled-run-resources'
import { waitForContentScript, waitForTabComplete } from './background-fetch'
import {
  buildScheduledExportOptions,
  classifyScheduledDownloadFailure,
  recordScheduledFailure,
  recordScheduledRateLimit
} from './scheduled-policy'
import type { ScheduledStatusReporter } from './scheduled-status'

function activeRecentSettings(settings: SettingsStorage['settings'], manual: boolean) {
  const schedule = settings?.scheduledExport
  if (
    schedule?.platforms?.chatgpt?.recentChangedOnly !== true ||
    (!manual && (schedule.enabled !== true || schedule.platforms.chatgpt.enabled === false))
  )
    return undefined
  return mergeExtensionSettings(settings)
}

async function readActiveRecentSettings(manual: boolean) {
  const { settings } = await chrome.storage.local.get<SettingsStorage>('settings')
  return activeRecentSettings(settings, manual)
}

interface RecentResponse<T> {
  data?: T
  error?: string
  meta?: { restriction?: RecentChatGptRestriction }
}

/** Stage verified versions within the activity window and configured detail cap. */
export async function runRecentChatGptExport(
  runStartedAt: number,
  config: ScheduledExportSettings,
  budget: ScheduledRunBudget,
  reporter: ScheduledStatusReporter,
  signal?: AbortSignal,
  runId?: string,
  recentDays?: number
): Promise<void> {
  const { status } = reporter
  const manual = recentDays !== undefined
  status.recentChatGpt = { checkedAt: runStartedAt, pending: 0, unknownVersions: 0, upToDate: 0 }
  let tabId: number | undefined
  const scheduleState: RecentChatGptScheduleState = { lastAttemptAt: runStartedAt }
  const persistSchedule = () =>
    chrome.storage.local.set({ [RECENT_CHATGPT_SCHEDULE_KEY]: scheduleState })
  const fail = (reason: ScheduledExportFailureReason) => {
    status.lastRunFailed += 1
    recordScheduledFailure(status, reason)
    void reporter.persist()
  }
  const stopOnRestriction = async (restriction?: RecentChatGptRestriction) => {
    if (!restriction) return false
    const retryAfterUntil = restriction.retryAfterUntil
    if (typeof retryAfterUntil === 'number' && Number.isFinite(retryAfterUntil)) {
      scheduleState.retryAfterUntil = retryAfterUntil
      await persistSchedule()
      status.recentChatGpt = { ...status.recentChatGpt!, retryAfterUntil }
    }
    const auth = restriction.reason === 'authentication_required'
    reporter.markPlatformStatus('chatgpt', auth ? 'auth_required' : 'rate_limited')
    if (!auth) recordScheduledRateLimit(status, 'chatgpt')
    fail(restriction.reason)
    return true
  }

  try {
    // Consume the slot before a tab or provider request can start, including on an empty page.
    throwIfExportCancelled(signal)
    // Stop on a settings read failure instead of falling back to options
    // that may disable redaction. Recheck opt-in before opening the tab.
    const stored = await chrome.storage.local.get<
      SettingsStorage & {
        [RECENT_CHATGPT_SCHEDULE_KEY]?: RecentChatGptScheduleState
      }
    >(['settings', RECENT_CHATGPT_SCHEDULE_KEY])
    if (!activeRecentSettings(stored.settings, manual)) return
    const previous = stored[RECENT_CHATGPT_SCHEDULE_KEY]
    if ((previous?.retryAfterUntil ?? 0) > Date.now()) {
      reporter.markPlatformStatus('chatgpt', 'rate_limited')
      status.recentChatGpt.retryAfterUntil = previous?.retryAfterUntil
      return
    }
    if (previous?.deferred) scheduleState.deferred = previous.deferred
    await persistSchedule()
    throwIfExportCancelled(signal)
    const tab = await chrome.tabs.create({ url: PLATFORM_URLS.chatgpt, active: false })
    tabId = tab.id
    if (tabId === undefined) throw new Error('Could not open the ChatGPT tab')
    await registerScheduledRunTab(runId, tabId)
    await waitForTabComplete(tabId, 30_000, signal)
    const loadedTab = await chrome.tabs.get(tabId).catch(() => undefined)
    if (isLikelyProviderLoginUrl('chatgpt', loadedTab?.url)) {
      await stopOnRestriction({ reason: 'authentication_required' })
      return
    }
    await waitForContentScript(tabId, 'chatgpt', 10_000, signal)
    throwIfExportCancelled(signal)

    const items: ConversationListItem[] = []
    const maxPages = manual ? RECENT_CHATGPT_MANUAL_MAX_PAGES : 1
    const cutoff = recentChatGptWindowStart(runStartedAt, recentDays)
    const pacer = new ScheduledRequestPacer(config.requestDelayMs)
    let hasMore = true
    for (let page = 0; page < maxPages && hasMore; page++) {
      if (manual) await pacer.waitForTurn(signal)
      if (page > 0 && !(await readActiveRecentSettings(manual))) return
      const list: RecentResponse<RecentChatGptPage> | undefined = await chrome.tabs.sendMessage(
        tabId,
        { type: 'FETCH_RECENT_CHATGPT_PAGE', data: { offset: page * RECENT_CHATGPT_PAGE_SIZE } }
      )
      if (await stopOnRestriction(list?.meta?.restriction)) return
      throwIfExportCancelled(signal)
      if (list?.error || !Array.isArray(list?.data?.items)) {
        throw new Error('Could not read the recent ChatGPT metadata page')
      }
      items.push(...list.data.items.slice(0, RECENT_CHATGPT_PAGE_SIZE))
      hasMore = list.data.hasMore !== false || list.data.items.length > RECENT_CHATGPT_PAGE_SIZE
      if (
        items.every(
          (item, index) =>
            Number.isFinite(item.updatedAt) &&
            (index === 0 || items[index - 1].updatedAt! >= item.updatedAt!)
        ) &&
        (items.at(-1)?.updatedAt ?? Infinity) < cutoff
      )
        break
    }
    const keys = items
      .filter(item => isRecentChatGptId(item.id))
      .map(item => recentChatGptVersionKey(item.id))
    const completed = await chrome.storage.local.get(keys)
    const { eligible, ...counts } = selectRecentChatGptCandidates(
      items,
      hasMore,
      runStartedAt,
      id => completed[recentChatGptVersionKey(id)],
      recentDays
    )
    status.recentChatGpt = { checkedAt: runStartedAt, ...counts, pending: eligible.length }
    reporter.markPlatformStatus('chatgpt', 'ready')

    const cap = recentChatGptMaxPerRun(config.platforms.chatgpt)
    // Keep only failed versions that are still eligible in this scan. Give
    // untried versions priority, then revisit the oldest failed attempt first.
    const deferred = scheduleState.deferred ?? {}
    const current = Object.fromEntries(
      eligible
        .filter(item => deferred[item.id]?.version === item.updatedAt)
        .map(item => [item.id, deferred[item.id]])
    )
    if (Object.keys(current).length) scheduleState.deferred = current
    else delete scheduleState.deferred
    if (Object.keys(current).length !== Object.keys(deferred).length) await persistSchedule()
    const defer = async (id: string, version: number) => {
      current[id] = { version, attemptedAt: runStartedAt }
      scheduleState.deferred = current
      await persistSchedule()
    }
    eligible.sort((a, b) => (current[a.id]?.attemptedAt ?? 0) - (current[b.id]?.attemptedAt ?? 0))

    let consecutiveItemFailures = 0
    const stopAfterItemFailure = async (
      reason: ScheduledExportFailureReason,
      id: string,
      version: number
    ) => {
      fail(reason)
      await defer(id, version)
      consecutiveItemFailures += 1
      if (consecutiveItemFailures < RECENT_CHATGPT_CONSECUTIVE_FAILURE_LIMIT) return false
      status.recentChatGpt = { ...status.recentChatGpt!, stoppedAfterConsecutiveFailures: true }
      reporter.markPlatformStatus('chatgpt', 'error')
      return true
    }

    for (const item of eligible.slice(0, cap)) {
      await pacer.waitForTurn(signal)
      if (!(await readActiveRecentSettings(manual))) break
      throwIfExportCancelled(signal)
      if (!budget.tryClaim()) break
      status.recentChatGpt = { ...status.recentChatGpt, pending: status.recentChatGpt.pending - 1 }
      void reporter.persist()

      const detail: RecentResponse<Conversation | null> | undefined = await chrome.tabs.sendMessage(
        tabId,
        {
          type: 'FETCH_RECENT_CHATGPT_DETAIL',
          data: { id: item.id }
        }
      )
      if (await stopOnRestriction(detail?.meta?.restriction)) break
      throwIfExportCancelled(signal)
      if (detail?.error || detail?.data === undefined) {
        reporter.markPlatformStatus('chatgpt', 'error')
        fail('detail_unavailable')
        break
      }
      if (detail.data === null) {
        if (await stopAfterItemFailure('detail_unavailable', item.id, item.updatedAt)) break
        continue
      }

      const conversation = detail.data
      // The detail can change while the list is read. Only stage a version
      // whose provider time is at least as recent as the selected list entry
      // and still belongs to this run's window.
      const version = conversation.providerUpdatedAt
      if (
        conversation.platform !== 'chatgpt' ||
        conversation.source !== 'api' ||
        isTranscriptVerified(conversation) !== true ||
        !hasUsableConversation(conversation, item.id) ||
        version === undefined ||
        !Number.isFinite(version) ||
        version < item.updatedAt ||
        version > runStartedAt ||
        conversation.messages.some(
          message =>
            (message.role !== 'user' && message.role !== 'assistant') ||
            !isoTimestamp(message.timestamp)
        )
      ) {
        if (await stopAfterItemFailure('detail_incomplete', item.id, item.updatedAt)) break
        continue
      }

      const exportSettings = await readActiveRecentSettings(manual)
      if (!exportSettings) break
      const exportedAt = Date.now()
      let url: string
      try {
        const title = conversation.title.replace(/\s*[\r\n]+\s*/g, ' ').trim()
        const markdown = conversationToMarkdown(
          { ...conversation, title, url: item.url },
          {
            ...buildScheduledExportOptions('markdown'),
            safeShare: exportSettings.safeShare === true,
            exportedAt,
            providerUpdatedAt: version,
            locale: 'en',
            includeMetadata: true,
            showMessageTimestamps: true,
            includeCodeBlocks: true,
            includeImages: true,
            includeUploadedFiles: true,
            referenceExportMode: 'titles',
            mergeProgressUpdates: false,
            exportArtifacts: false,
            assistantDisplayName: undefined
          }
        )
        url = textToDataUrl(markdown, 'text/markdown')
      } catch {
        if (await stopAfterItemFailure('serialization_failed', item.id, item.updatedAt)) break
        continue
      }

      const stamp = new Date(version).toISOString().replace(/:/g, '-')
      const filename = `${RECENT_CHATGPT_STAGING_FOLDER}/${item.id}-${stamp}.md`
      let startedId: number | undefined
      try {
        const id = await downloadAndWait(
          { url, filename, saveAs: false, conflictAction: 'uniquify' },
          60_000,
          chrome.downloads,
          {
            signal,
            onStarted: async id => {
              startedId = id
              await retainPendingDownload(id, {
                kind: 'recent-chatgpt',
                id: item.id,
                providerUpdatedAt: version
              })
              await registerScheduledRunDownload(runId, id)
            }
          }
        )
        try {
          await completePendingDownload(id)
        } catch (error) {
          fail('history_write_failed')
          if (error instanceof RecentChatGptStagingPathError) {
            await defer(item.id, item.updatedAt)
          }
          break
        }
        consecutiveItemFailures = 0
        status.lastRunExported += 1
        void reporter.persist()
      } catch (error) {
        if (isExportCancelledError(error)) throw error
        fail(classifyScheduledDownloadFailure(error))
        break
      } finally {
        if (startedId !== undefined && runId) {
          await releaseScheduledRunResource(runId, 'downloadIds', startedId)
        }
      }
    }
  } catch (error) {
    if (isExportCancelledError(error) || signal?.aborted) {
      status.lastRunCancelled = true
    } else {
      reporter.markPlatformStatus('chatgpt', 'error')
      status.lastRunError = 'The recent ChatGPT check could not finish.'
    }
  } finally {
    if (tabId !== undefined) {
      await chrome.tabs.remove(tabId).catch(() => undefined)
      if (runId) await releaseScheduledRunResource(runId, 'tabIds', tabId)
    }
  }
}
