import { expect, test } from 'vitest'
import { changedListFields, contentKey, groupMatchSignature, listedVersionDeleted } from '../src/posts/post-list-change.ts'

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

test('group signature ignores site-specific media paths and still compares the other fields', () => {
  const shared = { phone: '13025796307', name: '美美', age: 27, household: '350', service: '同项', topicInfo: { topicName: '內地夜遊' }, title: 'title', status: 0, isPrivate: 0, postTop: 0 }
  const left = { ...shared, media: ['/api/resource/image/a.jpg'], avatar: ['/a.jpg'], video: ['/v1.mp4'], content: '甲' }
  const right = { ...shared, media: ['/api/resource/image/b.jpg'], avatar: ['/b.jpg'], video: ['/v2.mp4'], content: '乙' }
  expect(groupMatchSignature(left)).toBe(groupMatchSignature(right))
  expect(groupMatchSignature({ ...shared, phone: '1' })).not.toBe(groupMatchSignature({ ...shared, phone: '2' }))
  expect(contentKey(left)).not.toBe(contentKey(right))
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
