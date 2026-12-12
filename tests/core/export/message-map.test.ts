import { expect, it } from 'vitest'
import { conversationToMarkdown } from '../../../src/core/export-markdown'
import { buildExportOptions } from '../../../src/core/export-options'
import { extractGeminiMessagesFromDetailPayload } from '../../../src/providers/gemini/batchexecute'
import type { Conversation } from '../../../src/core/types'

const chat: Conversation = {
  id: '00000000-0000-4000-8000-000000000001',
  platform: 'chatgpt',
  title: 'Synthetic',
  url: 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001',
  activeBranchId: 'tip',
  source: 'api',
  sourceCompleteness: 'verified',
  messages: [
    { id: 'local', idOrigin: 'generated', role: 'user', content: '> quote', timestamp: 10000 },
    {
      id: 'provider-2',
      idOrigin: 'provider',
      role: 'assistant',
      content: 'reply',
      attachments: [{ type: 'image', url: '' }]
    }
  ]
}
const options = buildExportOptions('markdown', { includeMessageMap: true })
function readMap(conversation: Conversation) {
  const md = conversationToMarkdown(conversation, options)
  const encoded = md.match(/^- \*\*message_map_v1:\*\* (.+)$/m)?.[1]
  expect(encoded).toBeTruthy()
  return JSON.parse(atob(encoded!))
}

it('maps the visible branch in order without claiming generated IDs or available media', () => {
  const map = readMap(chat)
  expect(map).toEqual({
    coverage: 'visible',
    branchTip: 'tip',
    messages: [
      {
        ordinal: 1,
        role: 'user',
        idOrigin: 'generated',
        providerId: null,
        utc: '1970-01-01T00:00:10.000Z',
        attachments: 'none-reported'
      },
      {
        ordinal: 2,
        role: 'assistant',
        idOrigin: 'provider',
        providerId: 'provider-2',
        utc: null,
        attachments: 'unavailable'
      }
    ]
  })
})

it('does not expose the map by default, in share copies, or without metadata', () => {
  for (const settings of [
    buildExportOptions('markdown'),
    { ...options, safeShare: true },
    { ...options, includeMetadata: false }
  ]) {
    expect(conversationToMarkdown(chat, settings)).not.toContain('message_map_v1')
  }
})

it('distinguishes Gemini response IDs from derived prompts and generated fallbacks', () => {
  const turn = (id?: string) => [['c', id], null, [['prompt']], [[[null, ['reply']]]], [10]]
  const messages = extractGeminiMessagesFromDetailPayload([[turn(), turn('r1')]])
  const map = readMap({ ...chat, platform: 'gemini', activeBranchId: undefined, messages })
  expect(map.branchTip).toBeNull()
  expect(
    map.messages.map((row: { idOrigin: string; providerId: string | null }) => [
      row.idOrigin,
      row.providerId
    ])
  ).toEqual([
    ['derived', null],
    ['provider', 'r1'],
    ['generated', null],
    ['generated', null]
  ])
})
