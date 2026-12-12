import { expect, it } from 'vitest'
import { conversationToMarkdown } from '../../../src/core/export-markdown'
import { buildExportOptions } from '../../../src/core/export-options'
import { extractGeminiMessagesFromDetailPayload } from '../../../src/providers/gemini/batchexecute'
import type { Conversation } from '../../../src/core/types'

const options = buildExportOptions('markdown', { includeMessageMap: true })
function readMap(conversation: Conversation) {
  const md = conversationToMarkdown(conversation, options)
  const encoded = md.match(/^- \*\*message_map_v1:\*\* (.+)$/m)?.[1]
  expect(encoded).toBeTruthy()
  return JSON.parse(atob(encoded!))
}

it('distinguishes Gemini response IDs from derived prompts and generated fallbacks', () => {
  const turn = (id?: string) => [['c', id], null, [['prompt']], [[[null, ['reply']]]], [10]]
  const messages = extractGeminiMessagesFromDetailPayload([[turn(), turn('r1')]])
  const map = readMap({
    id: 'fixture',
    title: 'Synthetic',
    url: 'https://gemini.google.com/app/fixture',
    platform: 'gemini',
    messages
  })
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
