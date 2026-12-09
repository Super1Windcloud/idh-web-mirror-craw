/** GET /api/app/post/lastPostNew 的响应。result.total 是有数据的页数，result.last_page 是帖子条数。 */
export interface LastPostNewResponse {
  code: number
  msg?: string
  result?: LastPostNewPage
}

export interface LastPostNewPage {
  data: LastPostNewItem[]
  total: number
  last_page: number
  per_page: number
  current_page: number
}

export interface LastPostNewItem {
  id: number
  uid: number
  topicId: number
  discussId: number
  type: number
  cut: number
  postTop: number
  status: number
  isPrivate: number
  readCount: number
  commentCount: number
  collectionCount: number
  isCollection: boolean
  isFollow: boolean
  latitude: number
  longitude: number
  title: string
  content: string
  brief: string
  name: string
  age: string
  household: string
  service: string
  phone: string
  address: string
  topicName: string
  createTime: string
  expirationTime: string | null
  upTime: string | null
  media: string[]
  avatar: string[] | null
  video: string[] | null
  approve: string[] | null
  /** 已保存列表和当前第 1 页里这四个字段都是 null，没有见过非空值。 */
  contentColor: null
  discussTitle: null
  voteId: null
  voteInfo: null
  userInfo: LastPostNewUser
}

export interface LastPostNewUser {
  uid: number
  username: string
  avatar: string
  intro: string
  vip: number
  level: number
  gender: number
  type: number
}
