import { expect, test } from 'vitest'
import { changedListFields, contentKey, listedVersionDeleted } from '../src/post-list-change.ts'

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

test('content key ignores read counts and matches topic from either side', () => {
  const live = { content: '同一篇', media: ['/a.jpg'], topicName: '澳門HJ', readCount: 9, expirationTime: '2026-12-09 00:00:00' }
  const saved = { content: '同一篇', media: ['/a.jpg'], topicInfo: { topicName: '澳門HJ' }, readCount: 1, expirationTime: null }
  expect(contentKey(live)).toBe(contentKey(saved))
  expect(contentKey({ ...live, content: '另一篇' })).not.toBe(contentKey(saved))
})

test('deletion matches id plus field content', () => {
  const oldPost = { content: '旧正文', media: ['/a.jpg'] }
  const nextPost = { content: '新正文', media: ['/b.jpg'] }
  const keyed = [{ id: 7, contentKey: contentKey(oldPost) }]
  expect(listedVersionDeleted(oldPost, keyed, [])).toBe(true)
  expect(listedVersionDeleted(nextPost, keyed, [])).toBe(false)
  expect(listedVersionDeleted(oldPost, [{ id: 7 }], [oldPost])).toBe(true)
  expect(listedVersionDeleted(nextPost, [{ id: 7 }], [oldPost])).toBe(false)
  expect(listedVersionDeleted(nextPost, [{ id: 7 }], [])).toBe(true)
})
