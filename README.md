# web-mirror-craw

抓取目标站点前台公开数据的本地镜像工具（Node 26+，无需额外运行时依赖）。

## 配置

站点、密钥等环境相关信息不写入仓库，统一通过根目录 `.env` 注入。首次使用先复制模板：

```bash
cp .env.example .env
```

`.env` 内容示例：

```dotenv
# 目标站点，逗号分隔
CRAWL_SITES=example-a.com,example-b.com
# 可选：输出目录，默认 data
CRAWL_OUT_DIR=data
# 可选：Firecrawl 版本使用的密钥
FIRECRAWL_API_KEY=
```

`.env` 已在 `.gitignore` 中，不会进入版本库；也可以在命令行用 `--sites` / `--out` 临时覆盖。

### 站点登录授权

在 `.env` 中分别填写两站登录后 API 请求头 `token` 的原始值，留空时匿名请求。

```dotenv
IDH166_AUTH_TOKEN=
YQ141_AUTH_TOKEN=
```

也可以在 `.env` 中填写 `IDH166_LOGIN_USERNAME`、`IDH166_LOGIN_PASSWORD`、`YQ141_LOGIN_USERNAME` 和 `YQ141_LOGIN_PASSWORD`，用以下命令获取 Token。

```bash
npm run login -- idh166.com
npm run login -- yq141.com
```

`npm run login` 会依次登录两站。验证码图片交给本机 `grok` CLI 识别；识别失败且当前是交互终端时，再打开命令打印的图片路径并手工输入。识别错误会换一张图重试，最多 3 次。成功后命令会更新 `.env` 中对应的 `*_AUTH_TOKEN`。可用 `GROK_BIN` 指定 grok 可执行文件。

`just schedule-crawl` 每次增量归档前先检查两站 token。缺失、被拒绝或 12 小时内到期时，走与 `just login` 相同的验证码登录并写回 `.env`，然后再抓取。计划任务进程的 PATH 若没有 grok，会补上当前用户的用户与系统 PATH。

`crawl` 和 `crawl:posts` 会把各自的凭证用于对应站点的 API 请求。`crawl:firecrawl` 按匿名身份抓取站点，`FIRECRAWL_API_KEY` 用于调用 Firecrawl 服务。首次对照登录结果时可指定新目录，例如 `npm run crawl:posts -- --out data/authenticated`，以读取新的接口响应。

## 数据范围

通过站点 H5 前端使用的接口（`/api/app/*`）读取以下数据，接口可见范围由站点和账号权限决定。

- 话题分类、热门话题、话题详情、公告、站点配置、友情链接
- 帖子列表（全站最新 + 各话题分页）、热门帖、帖子详情
- 帖子评论（逐帖分页）
- 帖子/评论中出现的用户公开资料（uid、昵称、头像、等级、简介等）
- 图片 / 视频 / 头像等媒体文件

抓取流程不调用完整用户资料和私信接口。图文导出继续按公开发布状态筛选帖子。

## 用法

```bash
npm run crawl
```

常用参数：

| 参数            | 说明                           | 默认                      |
| --------------- | ------------------------------ | ------------------------- |
| `--sites`       | 站点列表，逗号分隔             | `CRAWL_SITES`             |
| `--out`         | 输出目录                       | `CRAWL_OUT_DIR` 或 `data` |
| `--concurrency` | 每站并发请求数                 | `2`                       |
| `--interval`    | 请求最小间隔（毫秒）           | `350`                     |
| `--no-media`    | 只抓 JSON，不下载媒体          | 关闭                      |
| `--no-video`    | 跳过视频                       | 关闭                      |
| `--max-posts`   | 每站最多抓多少帖子（0 为全部） | `0`                       |
| `--refresh`     | 忽略本地接口缓存，强制重新请求 | 关闭                      |

支持断点续爬：重复执行同一条命令即可补齐未完成的帖子、评论与媒体。

### 增量抓取

```bash
npm run crawl:incremental
```

首次增量运行会在输出目录写入 `.archive-layout` 固定归档位置。新的默认 `data` 使用 `data/authenticated`，已有的平铺归档继续使用原目录。增量、默认归档服务和计划核对共用此位置。

增量任务在独立目录暂存网络结果，提交时复核归档和删除记录。同编号的新版本按内容指纹保存，缺图可补下载。发布缓存通过文件元数据检查输入、输出和缺失图片，输入无变化时跳过详情正文和 HTML 的读取。带 `--refresh` 的全量归档可重新生成页面。

每次增量运行的结果写入 `runs/<runId>.json`，`summary.json` 保存最近一次结果。`fetchedThisRun` 为本轮完成抓取的帖子数，`newVersions` 为本轮新写入的同编号变更版本数，`media.downloaded` 为本轮下载数。部分请求失败时，`status` 为 `partial`，`publication` 单独记录归档是否发布。仅媒体失败仍允许正常退出，列表、详情或评论请求失败时增量命令返回非零退出码。

详情写入前校验响应码和帖子编号。仅在话题或热门列表出现的已知编号会通过详情指纹核对版本。评论失败时，站点目录的 `pending-comments.json` 记录编号和版本指纹。下轮确认原版本仍有效后，复用成功的分页并补抓失败页。原版本已删除或编号已换版时停止补抓。

定时核对会恢复中断的删除事务，清除无指纹的旧记录和精确匹配的本地副本，并修复合并索引中仍带有已删除指纹的来源。删除记录含损坏行、非法站点、编号或指纹时，任务报告行号并停止，保留原文件。

定时增量保持主列表全扫。某话题上次完整扫描无独有 ID，且距今不足 24 小时、分页信息相同、本轮前三页仍与主列表重合时，本轮只扫描该话题前三页。下一轮重新完整扫描该话题，补查本轮未访问的深页。缺少基线、元数据变化或扫描异常时继续完整扫描。每站运行报告的 `topicPagination` 记录模式、实际页数和发现的独有 ID 数。手动 `just crawl-incremental` 默认完整扫描话题，也可传 `--adaptive-topic-pages` 试用定时策略。

### 帖子图文合并

```bash
npm run crawl:posts
```

刷新目标站点的公开帖子列表，复用已有帖子详情和正文图片，补抓缺失的详情与图片。历史帖子从列表消失时重新核对公开详情，仍可读取的帖子也会纳入。汇总写入 `data/posts-merged.jsonl`，按发布时间倒序，每行包含 `site`、`id`、`createTime`、`title`、`content` 和 `images`。图片路径相对输出目录，资源获取失败时保留原始 URL，`path` 为 `null`。同一站点按帖子 ID 去重，跨站保留各自来源。

此命令跳过评论、头像和视频下载，使用已有的 `data/<host>/media/` 保存图片。

### 一键生成离线图文 HTML

```bash
npm run archive
```

命令读取 `.env` 中的 `CRAWL_SITES` 和站点授权，刷新公开帖子列表，复用缓存详情和图片，再生成 `data/authenticated/posts-merged.jsonl` 与 `data/authenticated/index.html`。可通过 `--out` 指定其他目录，例如 `npm run archive -- --out data/new-archive`。

全量抓取在独立目录暂存网络结果，期间归档服务仍可处理删除。发布前在锁内复核归档索引和删除记录；发现变化时丢弃过期暂存，按当前版本重新抓取一次。

已配置账号和密码的站点，Token 缺失或过期时会用 grok CLI 识别验证码并重新登录。站点登录配置留空时按匿名身份请求。默认使用原生直连。

HTML 按正文去重，以最新一篇为展示记录，保留各来源帖子 ID 并合并不同图片。页面可离线浏览，支持搜索、站点筛选、分页和系统深浅色主题。移动页面时请一并保留同一输出目录下的站点图片目录。

点击「范围筛选」可组合身高（厘米）、年龄（岁）和体重（公斤或斤），也可只填上限或下限。范围包含两端，收起后仍生效。年龄取自帖子标签，身高和体重取自正文。体重省略单位时，沿用原筛选规则，数值小于 70 按公斤、其余按斤计算。启用某项范围时会排除缺少该项数据的帖子。

通过 `npm run server` 启动的本地归档服务打开页面，点「收藏」可把帖子从首页移入收藏夹，点「取消收藏」即可移回。归档目录的 `favorites.jsonl` 每行记录一个来源，包含 `site`、`id`、可选的 `contentKey` 和收藏时间 `favoritedAt`。正文和图片仍由原归档提供。

首次读取时，服务会将旧版 `favorites.json` 迁移为 JSONL 并保留 `favorites.json.bak`。旧记录缺少收藏时间时写入 `null`。原服务地址下的浏览器收藏会自动合并。直接打开 HTML 文件时，可在收藏夹「导出旧收藏」，再到本地服务的收藏夹「导入收藏」。导入支持 JSONL 和旧版 JSON。

## 清理已删除帖子的残留

`npm run cleanup-deleted` 预览当前归档的可清理数量，`npm run cleanup-deleted -- --apply` 执行清理。也可用 `just cleanup-deleted` 和 `just cleanup-deleted --apply`。

交互删除和历史清理会按站点、编号、内容指纹清理详情、帖子记录和列表缓存中的对应版本。列表页保留空占位以维持分页。评论只有帖子编号，若同编号仍有其他版本则保留评论。视频、图片和评论图片按引用检查，保留共享文件和删除记录。清理结果只统计可通过现有记录确认归属的文件。

## 统计

```bash
npm run stats -- --out data
```

输出每站帖子/评论/用户/媒体数量、体积与话题分布，并写入 `data/stats.json`。

### Firecrawl 版本

Firecrawl 密钥从 `.env` 的 `FIRECRAWL_API_KEY` 读取，兼容旧的 `API_KEY`。

```bash
npm run crawl:firecrawl -- --max-list-pages 1 --max-posts 1 --max-comment-pages 1 --no-media
```

此命令使用 Firecrawl Scrape API 获取公开 GET 接口的原始 JSON，POST 查询和媒体下载仍直连站点。默认输出到 `data-firecrawl`，沿用上表参数、输出结构和本地断点续爬。每次未命中本地缓存的 GET 会发起 Firecrawl 请求，`--max-posts` 只限制帖子详情数量，列表发现仍由 `--max-list-pages` 控制。

## 输出结构

```text
data/
  summary.json                  # 各站汇总
  <host>/
    api/                        # 原始接口响应（按接口/分页缓存，便于续爬与核对）
      posts/post_<id>.json
      comments/post_<id>_p<n>.json
      list_lastPostNew_p<n>.json
      topic_<id>.json
      ...
    posts.jsonl                 # 帖子完整数据，一行一条
    comments.jsonl              # 评论完整数据，一行一条
    users.jsonl                 # 由帖子/评论聚合出的公开用户资料
    media-manifest.jsonl        # 媒体下载清单（url、本地路径、大小、类型）
    media/                      # 图片、视频、头像
    failures.jsonl              # 失败记录
    report.json                 # 本次运行统计
```

## 验证

```bash
npm run typecheck
npm test
```
