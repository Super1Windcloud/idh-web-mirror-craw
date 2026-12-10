import { expect, test } from 'vitest'
import { CONTENT_SIMILARITY_THRESHOLD, contentSimilar, groupIndexes, orderByPreferredSite, preferredSourceRank } from '../src/archive/content-similarity.ts'

const shared = '同一篇正文'.repeat(80)

test('newlines are removed before similarity, so only the remaining text is compared', () => {
  expect(contentSimilar('同一行\r\n正文', '同一行\n正文')).toBe(true)
  expect(contentSimilar('同一行\r\n正文', '同一行正文')).toBe(true)
  expect(groupIndexes(['甲\n乙', '乙', '甲乙'])).toEqual([[0, 2], [1]])
})

test('similar or identical content stays apart when the other fields differ', () => {
  const idh = `${shared}\ntelegram號   @luxi8898\n電話   13025796307`
  const yq = `${shared}\n飛機電報號   @luxi8898\nQQ號   952638422\n電話   13025796307`
  expect(groupIndexes([yq, idh, idh], CONTENT_SIMILARITY_THRESHOLD, ['same', 'same', 'other-phone'])).toEqual([[0, 1], [2]])
  expect(groupIndexes([idh, idh], CONTENT_SIMILARITY_THRESHOLD, ['phone-a', 'phone-b'])).toEqual([[0], [1]])
})

test('small contact-line differences stay above 0.9 and group', () => {
  const idh = `${shared}\ntelegram號   @luxi8898\n電話   13025796307`
  const yq = `${shared}\n飛機電報號   @luxi8898\nQQ號   952638422\n電話   13025796307`
  expect(contentSimilar(idh, yq)).toBe(true)
  expect(groupIndexes([yq, '完全不同的另一篇正文', idh])).toEqual([[0, 2], [1]])
})

test('clearly different content stays apart, and empty content never merges', () => {
  const left = '甲'.repeat(120)
  const right = '乙'.repeat(120)
  expect(contentSimilar(left, right)).toBe(false)
  expect(groupIndexes([left, right, '', '   ', '\n\n'])).toEqual([[0], [1], [2], [3], [4]])
})

test('near matches do not pull a farther post into the same group', () => {
  const first = 'A'.repeat(100)
  const second = `${'A'.repeat(90)}${'B'.repeat(10)}`
  const third = `${'A'.repeat(80)}${'B'.repeat(20)}`
  const groups = groupIndexes([first, second, third])
  expect(groups.flat().sort((left, right) => left - right)).toEqual([0, 1, 2])
  expect(groups.map(group => group.length).sort((left, right) => left - right)).toEqual([1, 2])
})

test('archive display prefers idh166.com, then newer posts', () => {
  expect(preferredSourceRank('IDH166.com')).toBe(0)
  expect(preferredSourceRank('yq141.com')).toBe(1)
  const ordered = orderByPreferredSite([
    { site: 'yq141.com', id: 2, createTime: '2026-12-07 21:55:26' },
    { site: 'idh166.com', id: 9, createTime: '2026-12-01 00:00:00' },
    { site: 'idh166.com', id: 3, createTime: '2026-12-07 21:55:09' },
  ], (left, right) => right.createTime.localeCompare(left.createTime) || left.id - right.id)
  expect(ordered.map(post => `${post.site}#${post.id}`)).toEqual([
    'idh166.com#3',
    'idh166.com#9',
    'yq141.com#2',
  ])
})
