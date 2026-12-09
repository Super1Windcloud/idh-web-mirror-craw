import { expect, test } from 'vitest'
import { changedListFields } from '../src/post-list-change.ts'

test('unchanged list row matches detail content, media and topic name', () => {
  const live = { content: '同一篇', media: ['/a.jpg'], video: null, topicName: '澳門HJ', phone: '123' }
  const saved = { content: '同一篇', media: ['/a.jpg'], topicInfo: { topicName: '澳門HJ' }, phone: '123' }
  expect(changedListFields(live, saved)).toEqual([])
})

test('changed content, phone or media is reported and viewer state is ignored', () => {
  const live = { content: '新正文', media: ['/b.jpg'], phone: '999', readCount: 8, isCollection: true, expirationTime: '2026-12-09 00:00:00' }
  const saved = { content: '旧正文', media: ['/a.jpg'], phone: '123', readCount: 1, isCollection: false, expirationTime: null }
  expect(changedListFields(live, saved)).toEqual(['content', 'media', 'phone'])
})
