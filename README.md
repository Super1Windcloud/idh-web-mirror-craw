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

`crawl` 和 `crawl --posts-only` 会把各自的凭证用于对应站点的 API 请求。`crawl --firecrawl` 按匿名身份抓取站点，`FIRECRAWL_API_KEY` 用于调用 Firecrawl 服务。首次对照登录结果时可指定新目录，例如 `npm run crawl -- --posts-only --refresh --out data-comparison`，以读取新的接口响应。

## 数据范围

通过站点 H5 前端使用的接口（`/api/app/*`）读取以下数据，接口可见范围由站点和账号权限决定。

本地[剩余接口清单](UNUSED-APIS.md#L1-L24)已排除项目当前调用的接口及提交 `3943c11` 清理的接口。该文档由 Git 忽略。

- 话题分类、热门话题、公告、站点配置、友情链接
- 帖子列表（全站最新 + 各话题分页）、热门帖、帖子详情
- 帖子正文图片。保留原始详情中的作者、头像、话题及视频字段，供内容指纹和视频筛选使用。所有抓取模式均跳过视频、头像、话题图片和独立用户资料聚合。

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
| `--max-posts`   | 每站最多抓多少帖子（0 为全部） | `0`                       |
| `--refresh`     | 忽略本地接口缓存，强制重新请求 | 关闭                      |

默认情况下，普通抓取、增量抓取、图文合并、离线归档、服务、统计和计划任务共用 `data/.archive-layout`。值为 `authenticated` 时站点数据保存在 `data/authenticated/`，值为 `.` 时保存在 `data/`。普通和增量抓取通过暂存、加锁和删除记录复核后发布，报告统一保存在 `data/runs/` 和 `data/summary.json`。

普通抓取和图文合并仍允许用 `CRAWL_OUT_DIR` 指定其他目录。命令行 `--out` 优先，显式指定 `data` 或当前归档路径仍使用同一归档。Firecrawl 默认独立写入 `data-firecrawl`。

普通抓取复用有效的非空分页与详情缓存。使用 `--refresh` 会重新请求列表和已列出的帖子详情，内容变化时按指纹另存版本。图文合并和全量归档刷新列表后复用匹配的详情。增量抓取会重新请求列表，并补抓仅在索引中存在的帖子。

分页响应会校验业务码、条目结构和返回的页码。旧空页会重新请求，新空页不再保存在站点缓存中。主列表开头连续两页为空时会再检查一页，其余情况下连续两个有效空页结束扫描。站点运行报告中的 `endPages` 记录确认结束的页码。清理删除内容留下的 `{}` 占位仍参与分页长度计算。

### 增量抓取

```bash
npm run crawl:incremental
```

首次写入时自动确定并固定布局。已有平铺归档继续使用原目录，新建的默认归档使用 `data/authenticated`。

增量任务在独立目录暂存网络结果，提交时复核归档和删除记录。同编号的新版本按内容指纹保存，缺图可补下载。发布缓存通过文件元数据检查输入、输出和缺失图片，输入无变化时跳过详情正文和 HTML 的读取。带 `--refresh` 的全量归档可重新生成页面。

每次增量运行的结果写入 `runs/<runId>.json`，`summary.json` 保存最近一次结果。`fetchedThisRun` 为本轮完成抓取的帖子数，`newVersions` 为本轮新写入的同编号变更版本数，`media.downloaded` 为本轮下载数。`media.downloadedBytes` 仅统计本轮成功下载的字节数，`skippedBytes` 是命中缓存的字节数，`totalBytes` 为两者之和。部分请求失败时，`status` 为 `partial`，`publication` 单独记录归档是否发布。仅媒体失败仍允许正常退出，列表或详情请求失败时增量命令返回非零退出码。

详情写入前校验响应码和帖子编号。仅在话题或热门列表出现的已知编号会通过详情指纹核对版本。全量和增量抓取均不请求评论列表，也不再下载评论图片或补抓历史评论。

定时核对会恢复中断的删除事务，清除无指纹的旧记录和精确匹配的本地副本，并修复合并索引中仍带有已删除指纹的来源。删除记录含损坏行、非法站点、编号或指纹时，任务报告行号并停止，保留原文件。

定时增量保持主列表全扫。按北京时间，上午运行时完整扫描话题并保存基线，下午或晚间运行时尝试缩短分页。仅图片下载失败不会使已发布的完整扫描基线失效。某话题上次完整扫描无独有 ID，且距今不足 24 小时、分页信息相同、本轮前三页仍与主列表重合时，本轮只扫描该话题前三页。下一轮重新完整扫描该话题，补查本轮未访问的深页。缺少基线、元数据变化或扫描异常时继续完整扫描。每站运行报告的 `topicPagination` 记录模式、实际页数和发现的独有 ID 数。手动 `just crawl-incremental` 默认完整扫描话题，也可传 `--adaptive-topic-pages` 试用定时策略。

### 帖子图文合并

```bash
npm run crawl -- --posts-only --refresh
```

刷新目标站点列表，复用已有详情和正文图片。写入当前归档时同步更新分组索引和 HTML，保留其他来源。需要按来源导出未分组的 `posts-merged.jsonl` 时，指定独立的新目录，例如 `npm run crawl -- --posts-only --refresh --out data-export`。

### 一键生成离线图文 HTML

```bash
npm run archive
```

命令读取 `.env` 中的 `CRAWL_SITES` 和站点授权，刷新公开帖子列表，复用缓存详情和图片，再在当前归档生成 `posts-merged.jsonl` 与 `index.html`。可通过 `--out` 指定其他目录，例如 `npm run archive -- --out data/new-archive`。

全量抓取在独立目录暂存网络结果，期间归档服务仍可处理删除。发布前在锁内复核归档索引和删除记录；发现变化时丢弃过期暂存，按当前版本重新抓取一次。

已配置账号和密码的站点，Token 缺失或过期时会用 grok CLI 识别验证码并重新登录。站点登录配置留空时按匿名身份请求。默认使用原生直连。

HTML 按正文去重，以最新一篇为展示记录，保留各来源帖子 ID 并合并不同图片。页面可离线浏览，支持搜索、站点筛选、分页和系统深浅色主题。移动页面时请一并保留同一输出目录下的站点图片目录。

点击「范围筛选」可组合身高（厘米）、年龄（岁）和体重（公斤或斤），也可只填上限或下限。范围包含两端，收起后仍生效。年龄取自帖子标签，身高和体重取自正文。体重省略单位时，沿用原筛选规则，数值小于 70 按公斤、其余按斤计算。启用某项范围时会排除缺少该项数据的帖子。

通过 `npm run server` 启动的本地归档服务打开页面，点「收藏」可把帖子从首页移入收藏夹，点「取消收藏」即可移回。归档目录的 `favorites.jsonl` 每行记录一个来源，包含 `site`、`id`、可选的 `contentKey` 和收藏时间 `favoritedAt`。正文和图片仍由原归档提供。

首页默认「最新发布」，可切换为「最早发布」。收藏夹默认「最近收藏」，也可按「最早收藏」或发帖时间排序。浏览器分别记住两个页面的选择。合并帖以各来源中最近一次收藏为准，时间相同的帖子保持归档顺序，缺少所选时间的帖子始终排在最后。

两个页面都支持按年龄、家用、身高、体重、罩杯和时长升降序排列。排序沿用筛选识别的值，体重统一按公斤比较，罩杯按 A 到 H 比较。同一篇帖子有多个值时，升序取最小值，降序取最大值。未识别的帖子始终排在最后。

首次读取时，服务会将旧版 `favorites.json` 迁移为 JSONL 并保留 `favorites.json.bak`。旧记录缺少收藏时间时写入 `null`。原服务地址下的浏览器收藏会自动合并。直接打开 HTML 文件时，可在收藏夹「导出旧收藏」，再到本地服务的收藏夹「导入收藏」。导入支持 JSONL 和旧版 JSON。

## 清理已删除帖子的残留

删除出错时，点「错误详情」可查看原始提示，点「知道了」后才会执行等待中的页面刷新。归档目录下的 `archive-error.log` 按行保存 JSON，记录时间、出错阶段、站点、帖子 ID、错误信息和堆栈。下一次写入将超过 1 MiB 时从头覆盖。浏览器暂时无法上报时会在当前标签页暂存，重新连接后只补报错误，不会再次提交删除。关闭标签页可能丢失尚未上报的记录。

`npm run cleanup-deleted` 预览当前归档的可清理数量，`npm run cleanup-deleted -- --apply` 执行清理。也可用 `just cleanup-deleted` 和 `just cleanup-deleted --apply`。

交互删除按站点、编号和内容指纹清理指定版本。先核对图片引用，再清理详情、帖子记录和列表缓存。列表页保留空占位以维持分页。同编号的其他版本或跨站来源仍在使用的图片会保留。新下载图片的清单按来源版本记录 `sourceId` 和 `contentKey`，同一 URL 只下载一次。

定时核对和手动清理还会遍历站点的 `media/` 目录，清掉文件已不存在的清单行，并删除没有索引、详情、站点记录、列表缓存或清单引用的孤立图片。请勿把其他用途的图片放在该目录。预览中 `orphanFiles` 和 `staleManifestRows` 分别是 `mediaFiles` 和 `manifestRows` 的子集。发现待提交抓取、HTML 与合并索引不一致或无法解析的来源记录时，停止扫描清理。

## 统计

```bash
npm run stats
just stats
```

两条命令任选其一。默认按 `data/.archive-layout` 选择归档目录，统计每站帖子、媒体数量、体积与话题分布，写入该目录的 `stats.json`。指定其他目录可用 `npm run stats -- --out data-firecrawl` 或 `just stats data-firecrawl`。

### Firecrawl 版本

Firecrawl 密钥从 `.env` 的 `FIRECRAWL_API_KEY` 读取，兼容旧的 `API_KEY`。

```bash
npm run crawl -- --firecrawl --max-list-pages 1 --max-posts 1 --no-media
```

此命令使用 Firecrawl Scrape API 获取公开 GET 接口的原始 JSON，POST 查询和媒体下载仍直连站点。默认输出到 `data-firecrawl`，沿用上表参数、输出结构和本地断点续爬。每次未命中本地缓存的 GET 会发起 Firecrawl 请求，`--max-posts` 只限制帖子详情数量，列表发现仍由 `--max-list-pages` 控制。

## 输出结构

```text
data/
  summary.json                  # 各站汇总
  runs/                         # 每次普通或增量抓取的运行报告
  .archive-layout               # 此示例为 authenticated
  authenticated/
    index.html
    posts-merged.jsonl
    favorites.jsonl
    deleted-posts.jsonl
    <host>/
      api/                        # 原始接口响应（按接口/分页缓存，便于续爬与核对）
        posts/post_<id>.json
        list_lastPostNew_p<n>.json
        ...
      posts.jsonl                 # 帖子完整数据，一行一条
      media-manifest.jsonl        # 媒体下载清单（url、本地路径、大小、类型）
      media/                      # 正文图片
      failures.jsonl              # 失败记录
      report.json                 # 本次运行统计
```

## 命令运行方式

`just server` 默认持续提供归档服务。其他命令默认完成一轮后退出。需要持续运行时使用以下命令，按 Ctrl+C 停止。

| 用途 | 单次执行 | 持续运行 |
| --- | --- | --- |
| 测试 | `just test` | `just test --watch` |
| 检查并按需刷新 Token | `just refresh-tokens` | `just refresh-tokens --watch` |

使用 npm 时分别运行 `npm test -- --watch` 和 `npm run refresh-tokens -- --watch` 开启监听。Token 监听默认每 10 分钟检查一次，可用 `--interval-minutes` 调整。计划任务继续使用 `--once`。

## 验证

```bash
npm run typecheck
npm test
```
