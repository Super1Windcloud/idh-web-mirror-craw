/** GET /api/app/post/detail 的响应。详情页 /#/pages/post/detail?id= 用查询参数 id 请求它。 */
export interface PostDetailResponse {
  /**
   * 业务码。0 表示成功，页面使用 result。
   * 500 时页面提示 msg，并回到广场。
   * 999 时页面提示 msg，并打开付费帖确认页 /pages/post/confirm。
   */
  code: number
  /** 业务消息。成功时为 success。 */
  msg?: string
  /** 帖子详情。失败响应里可以没有这一层。 */
  result?: PostDetail
}

/** result。下面的字段顺序与 idh166 帖子 18259 的成功响应一致。 */
export interface PostDetail {
  /** 帖子 id，对应详情地址 /#/pages/post/detail?id=。 */
  id: number
  /** 作者用户 id。 */
  uid: number
  /** 圈子 id，对应 topicInfo.id。 */
  topicId: number
  /** 讨论 id。大于 0 且 type 为 1 时，详情页显示讨论标签。已见值都是 0。 */
  discussId: number
  /** 讨论名。discussId 大于 0 时显示在讨论标签上。已见值都是 null。 */
  discussName: string | null
  /** 投票 id。type 为 4 且大于 0 时，页面初始化 voteInfo.options。已见值都是 null。 */
  voteId: number | null
  /** 标题字段。已见值都是字面量 title，页面实际使用 content、name 和标签。 */
  title: string
  /** 正文。页面把换行换成 br 后再排版。cut 为 1 时分享改用 brief。 */
  content: string
  /**
   * 帖子图片地址，站点相对路径。
   * showType 为 "1" 且 type 为 1 时做顶部轮播；showType 为 "0" 且 type 为 1 时放在「個人相冊」。
   * type 为 2 时页面只取第一条，解密后按 JSON 数组取出视频地址。
   */
  media: string[]
  /** 阅读数。 */
  readCount: number
  /** 是否置顶。0 否，1 是。列表在 status 为 0 时显示「置頂」。详情页不显示这个标记。 */
  postTop: number
  /**
   * 假帖标记。idh166 的详情总是返回，已见值为 0、1、2。当前详情页脚本不读取。
   * yq141 的同一接口响应里没有这个字段。
   */
  isFake?: number
  /**
   * 帖子种类。1 留在图文详情，2 按视频处理 media 第一条，3 改去文章页，4 显示投票。
   * 已见详情值都是 1。
   */
  type: number
  /** 地图地址。有值时详情页显示，并和经纬度一起打开地图。已见值都是空字符串。 */
  address: string
  /** 经度。已见值都是 0。 */
  longitude: number
  /** 纬度。已见值都是 0。 */
  latitude: number
  /** 发帖时间，格式 YYYY-MM-DD HH:mm:ss。详情页显示在称呼旁边。 */
  createTime: string
  /** 收藏数。收藏和取消收藏会在页面上加减。 */
  collectionCount: number
  /** 评论数。评论列表另请求 comment/list。 */
  commentCount: number
  /** 当前 token 对应用户是否已收藏这篇帖子。 */
  isCollection: boolean
  /** 当前 token 对应用户是否已关注作者。关注走 user/addFollow。 */
  isFollow: boolean
  /** 当前 token 对应用户是否已点赞。点赞走 post/addThumb，取消走 post/cancelThumb。 */
  isThumb: boolean
  /** 圈子信息。导航栏标题使用其中的 topicName。 */
  topicInfo: PostDetailTopic
  /** 作者信息。打赏弹层使用头像和用户名，评论区用 uid 标出「作者」。 */
  userInfo: PostDetailUser
  /**
   * 帖子状态。0 正常，1 待审核，2 已下架。
   * 只有 isAuthor 为真时，详情页才显示「待審核」或「已下架」。公开档案要求它为 0。
   */
  status: number
  /**
   * 是否为付费截断帖。0 直接显示正文。
   * 1 时详情在正文前再显示 brief，分享标题和图片也改用 brief。
   * 已见值都是 0。
   */
  cut: number
  /** 投票详情。type 为 4 时页面读取。已缓存的详情里都是 null。 */
  voteInfo: PostDetailVote | null
  /**
   * 当前用户是否已经投过票。为真时选项显示票数，并隐藏投票按钮。
   * 已见值都是 null。
   */
  isVoteResult: boolean | null
  /**
   * 图文展示方式，字符串而不是数字。
   * "0" 把 media 放在「個人相冊」；"1" 且 type 为 1 时把 media 放在顶部轮播。
   * 已见值都是 "0"。
   */
  showType: string
  /**
   * 是否显示打赏入口，字符串而不是数字。
   * "1" 时显示打赏，但 type 为 2 或 isAuthor 为真时不显示。打赏走 bill/reward。
   * 已见值都是 "0"。
   */
  rewardBtn: string
  /** 付费帖摘要。cut 为 1 时显示在正文前，分享也改用它。已见值都是空字符串。 */
  brief: string
  /** 私密标记。0 为公开，非 0 不收入公开档案。已见值都是 0。详情页脚本不读取。 */
  isPrivate: number
  /** 当前 token 对应用户是否为作者。为真时才显示待审核或已下架。已见值都是 false。 */
  isAuthor: boolean
  /** 视频地址。详情页标题是「視頻認證」，播放第一条。没有视频时为 null，页面显示「暫無內容」。 */
  video: string[] | null
  /** 帖子头像图。第一张同时做背景和头像。没有时为 null，页面不渲染这块。 */
  avatar: string[] | null
  /**
   * 附加字符串数组。已见的非空值只有字面量 "null"，没有审核状态枚举。
   * 没有该数组时为 null。详情页数据初始值是空数组，渲染时不读取它。
   */
  approve: string[] | null
  /** 帖子上的称呼。有值时显示为大字，并作为第一个标签。 */
  name: string
  /** 年龄。有值时标签显示为「${age}歲」。 */
  age: string
  /** 家用。有值时标签显示为「家用 ${household}」。 */
  household: string
  /** 服务。有值时标签显示为「服務 ${service}」。可以是空字符串。 */
  service: string
  /** 联系方式。有值时标签显示为「聯繫 ${phone}」，点击后拨号。 */
  phone: string
  /** 正文字色。已见详情都是 null，详情页脚本不读取。 */
  contentColor: null
}

/** 帖子详情里的圈子。成员、管理员和置顶帖在这条响应里是 null，完整对象来自 topic/detail。 */
export interface PostDetailTopic {
  /** 圈子 id，与帖子 topicId 相同。 */
  id: number
  /** 圈主用户 id。 */
  uid: number
  /**
   * 圈子分类 id。对应 topic/classList 的 cateId：
   * 1 澳門夜遊，2 澳門HJ，3 澳門外圍，4 內地夜遊，5 內地HJ，6 高端會所。
   */
  cateId: number
  /** 圈子名。详情页把它设为导航栏标题，例如 澳門夜遊、澳門HJ、內地夜遊。 */
  topicName: string
  /** 圈子简介。 */
  description: string
  /** 圈子封面图，站点相对路径。 */
  coverImage: string
  /** 圈子背景图，站点相对路径。圈子页用它做头图。 */
  bgImage: string
  /** 圈子置顶类型。已见值都是 0，详情页不读取。 */
  topType: number
  /** 圈子状态。已见值都是 0，详情页不读取。 */
  status: number
  /** 首页推荐标记。已见值都是 1，详情页不读取。 */
  indexRecommend: number
  /** 圈子成员数。详情里与 userCount 同时出现。 */
  userNum: number
  /** 圈子创建时间，格式 YYYY-MM-DD HH:mm:ss。 */
  createTime: string
  /** 圈主信息。圈子页会带 username。帖子详情里已见都是 null。 */
  userInfo: null
  /** 圈子帖子数。 */
  postCount: number
  /** 圈子成员数。详情里与 userNum 同时出现。 */
  userCount: number
  /** 管理员列表。帖子详情里已见都是 null。 */
  adminList: null
  /** 当前用户是否为圈子管理员。圈子页把它传给帖子列表。帖子详情里已见都是 null。 */
  isAdmin: null
  /** 圈子下的讨论列表。帖子详情里已见都是 null。 */
  discussList: null
  /** 当前用户是否已加入圈子。未加入私密圈子时圈子页会拦截帖子列表。帖子详情里已见都是 null。 */
  isJoin: null
  /** 圈子置顶帖。圈子页可以解除其中的置顶。帖子详情里已见都是 null。 */
  topPost: null
  /** 圈子成员列表。帖子详情里已见都是 null。 */
  userList: null
  /** 已见值都是 0。详情页和圈子页脚本都不读取。 */
  rest: number
  /** 圈子提问。帖子详情里已见都是 null，页面脚本不读取。 */
  question: null
  /** 圈子是否私密。0 公开，1 私密。私密且未加入时圈子页显示提示并停止加载帖子。已见值都是 0。 */
  isPrivacy: number
}

/** 帖子上的作者信息。头像是单个地址，帖子配图头像在 PostDetail.avatar。 */
export interface PostDetailUser {
  /** 作者用户 id，与帖子 uid 相同。 */
  uid: number
  /** 登录用户名。打赏弹层显示它。详情里的称呼使用帖子的 name。已见详情值都是空字符串。 */
  username: string
  /** 作者头像地址。打赏弹层使用它。 */
  avatar: string
  /** 性别。0 保密，1 男，2 女。已见值为 0 或 2。 */
  gender: number
  /** 会员标记。1 时评论区在用户名旁显示会员图标。已见值都是 1。 */
  vip: number
  /** 用户类型代码。已见值都是 0。 */
  type: number
  /** 作者简介。 */
  intro: string
  /** 用户等级。评论区按这个值显示等级图。已见值为 4 或 5。 */
  level: number
}

/** type 为 4 时的投票。已缓存的帖子详情里 voteInfo 都是 null。 */
export interface PostDetailVote {
  /** 投票 id。提交时作为 post/vote/userVote 的 id。 */
  id: number
  /** 投票标题。 */
  title: string
  /** 投票方式。1 单选，页面显示「單選」；2 多选，页面显示「多選」。 */
  type: number
  /** 截止时间文案。页面显示为「截止：${time}」。 */
  time: string
  /** 过期时间，Unix 秒。小于当前秒数时页面显示「投票已過期」并禁止再投。 */
  expireTime: number
  /** 选项。页面会自行补 checked，响应里没有这个字段。 */
  options: PostDetailVoteOption[]
}

/** 投票选项。 */
export interface PostDetailVoteOption {
  /** 选项 id。提交投票时放进 vote 数组。 */
  id: number
  /** 选项文字。 */
  content: string
  /** 票数。已投票或已过期时显示为「(${ticketNum}票)」。 */
  ticketNum: number
}
