/** GET /api/app/post/lastPostNew 的响应。 */
export interface LastPostNewResponse {
  /** 业务码。0 表示成功，401 和 420 表示 token 被拒绝。 */
  code: number
  /** 业务消息。成功时为 success。 */
  msg?: string
  /** 分页结果。失败响应里可以没有这一层。 */
  result?: LastPostNewPage
}

/** 主列表的一页。total 是有数据的页数，last_page 是帖子条数。 */
export interface LastPostNewPage {
  /** 当前页的帖子。每页最多 per_page 条，最后一页可以更少。 */
  data: LastPostNewItem[]
  /** 有数据的页数。爬虫不拿它做停止条件，而是一直请求到连续两页 data 为空。 */
  total: number
  /** 帖子条数。尽管字段名是 last_page，这里记的是条数。 */
  last_page: number
  /** 每页条数。这个接口固定为 5。 */
  per_page: number
  /** 本次请求的页号，对应查询参数 page。 */
  current_page: number
}

/** result.data 的一个元素。圈子名在 topicName，没有 topicInfo。 */
export interface LastPostNewItem {
  /** 帖子 id，对应详情地址 /#/pages/post/detail?id=。 */
  id: number
  /** 作者用户 id。 */
  uid: number
  /** 圈子 id。 */
  topicId: number
  /** 讨论 id。已见列表值都是 0，表示没有挂讨论。 */
  discussId: number
  /**
   * 帖子种类。1 和 4 打开图文详情，2 打开视频详情，3 打开文章。
   * 已见列表值都是 1。
   */
  type: number
  /**
   * 是否为付费截断帖。0 直接打开详情；1 先请求 post/getVipPostInfo，详情改显示 brief。
   * 已见列表值都是 0。
   */
  cut: number
  /** 是否置顶。0 否，1 是。status 为 0 时页面显示「置頂」。已见列表值都是 0，详情里出现过 1。 */
  postTop: number
  /** 帖子状态。0 正常，1 审核中，2 已下架。公开帖要求它为 0。已见列表值都是 0。 */
  status: number
  /** 私密标记。0 为公开，非 0 不收入公开档案。已见列表值都是 0。 */
  isPrivate: number
  /** 阅读数。 */
  readCount: number
  /** 评论数。 */
  commentCount: number
  /** 收藏数。 */
  collectionCount: number
  /** 当前 token 对应用户是否已收藏这篇帖子。 */
  isCollection: boolean
  /** 当前 token 对应用户是否已关注作者。 */
  isFollow: boolean
  /** 纬度。和 address、longitude 一起打开地图。已见列表值都是 0。 */
  latitude: number
  /** 经度。已见列表值都是 0。 */
  longitude: number
  /** 标题字段。已见列表每一行的值都是字面量 title，卡片实际使用 name 和 content。 */
  title: string
  /** 正文。 */
  content: string
  /** 付费帖摘要。cut 为 1 时详情页用它代替正文。已见列表值都是空字符串。 */
  brief: string
  /** 帖子上的称呼。详情标签原样显示。 */
  name: string
  /** 年龄。页面显示时在后面加「歲」。多数是两位数字。 */
  age: string
  /** 家用。页面显示为「家用 ${household}」。多数是三位数字。 */
  household: string
  /** 服务。页面显示为「服務 ${service}」。 */
  service: string
  /** 联系方式。页面显示为「聯繫 ${phone}」，档案里只保留数字并点击复制。 */
  phone: string
  /** 地图地址。详情页有值时显示并可打开地图。已见列表值都是空字符串。 */
  address: string
  /** 圈子名，例如 澳門HJ、內地夜遊、內地HJ、澳門夜遊、高級會所、澳門外圍。 */
  topicName: string
  /** 发帖时间，格式 YYYY-MM-DD HH:mm:ss。 */
  createTime: string
  /** 置顶到期时间。postTop 为 1 且 status 为 0 时显示「置頂到期時間」。格式同 createTime，未置顶时为 null。 */
  expirationTime: string | null
  /** 定时发布时间，对应 post/setTimePub 的 upTime。未设定时为 null。 */
  upTime: string | null
  /** 帖子图片地址。列表卡片在图文帖上展示第一张，详情页轮播整组。 */
  media: string[]
  /** 帖子头像图。列表卡片取对应下标，详情页用第一张做背景。没有时为 null，页面改用默认头像。 */
  avatar: string[] | null
  /** 视频地址。详情页标题是「視頻認證」，播放第一条。没有视频时为 null。 */
  video: string[] | null
  /**
   * 附加字符串数组。已见的非空值只有字面量 "null" 或 "[]"，没有审核状态枚举。
   * 没有该数组时为 null。
   */
  approve: string[] | null
  /** 正文字色。已观察的列表行都是 null。 */
  contentColor: null
  /** 讨论标题。discussId 为 0 时没有讨论，已观察的列表行都是 null。 */
  discussTitle: null
  /** 投票 id。已观察的列表行都是 null。 */
  voteId: null
  /** 投票详情。详情页会读其中的 title，并按 type 区分单选等样式。已观察的列表行都是 null。 */
  voteInfo: null
  /** 作者信息。 */
  userInfo: LastPostNewUser
}

/** 帖子上的作者信息。头像是单个地址，帖子配图头像在 LastPostNewItem.avatar。 */
export interface LastPostNewUser {
  /** 作者用户 id，与帖子 uid 相同。 */
  uid: number
  /** 登录用户名。卡片上的称呼使用帖子的 name。 */
  username: string
  /** 作者头像地址。 */
  avatar: string
  /** 作者简介。 */
  intro: string
  /** 会员标记。1 时用户主页在用户名旁显示会员图标。已见列表值都是 1。 */
  vip: number
  /** 用户等级。已见列表值为 4 或 5。 */
  level: number
  /** 性别。0 保密，1 男，2 女。已见列表值为 0 或 2。 */
  gender: number
  /** 用户类型代码。已见列表值都是 0。 */
  type: number
}
