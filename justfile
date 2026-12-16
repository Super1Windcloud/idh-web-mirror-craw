set windows-shell := ["pwsh", "-NoLogo", "-Command"]
set dotenv-load := true

# 列出全部命令
default:
    @just --list

# 用 tsdown 把 src 打包到 dist
build:
    npm run build

# 监听源码并重新打包
dev:
    npm run dev

# TypeScript 类型检查，不写出文件
typecheck:
    npm run typecheck

# 运行 Vitest；不带参数时进入监听模式，可加 run 只跑一轮
test *args:
    npm test -- {{ args }}

# 按 .env 账号密码登录并回写 token。验证码图片交给 grok CLI 识别，失败且在交互终端时再手工输入
login *sites:
    npm run login -- {{ sites }}

# 请求 user/userInfo，校验 IDH166_AUTH_TOKEN 与 YQ141_AUTH_TOKEN 是否仍可用
check-tokens:
    npm run check-tokens

# 请求两个站的主列表第 1 页，打印页数、总帖子数、每页条数和当前页
list-pages *args:
    npm run list-pages -- {{ args }}

# 每 10 分钟检查一次；到期前 30 分钟重新登录并写回 .env。验证码由 grok CLI 识别
refresh-tokens *args:
    npm run refresh-tokens -- {{ args }}

# 登记 Windows 计划任务：每天北京时间 09:00 和 21:00 执行增量归档。运行前 token 缺失、被拒绝或 12 小时内到期时自动登录。--show 查看，--remove 删除
schedule-crawl *args:
    npm run schedule-crawl -- {{ args }}

# 登记 Windows 计划任务：每天北京时间 09:00 和 21:00 核对删除记录的 contentKey
schedule-deleted-content-key *args:
    npm run schedule-deleted-content-key -- {{ args }}

# 全量抓取列表、详情、评论和媒体到 CRAWL_OUT_DIR（默认 data），重复执行续爬
crawl *args:
    npm run crawl -- {{ args }}

# 只补没有的帖子；编号还在但字段变了则另存为新帖，旧帖保留。删除去重要编号和字段都对上。不改列表缓存
crawl-incremental *args:
    npm run crawl:incremental -- {{ args }}

# 刷新公开列表，合并帖子正文和图片到 posts-merged.jsonl，跳过评论与视频
crawl-posts *args:
    npm run crawl:posts -- {{ args }}

# 刷新公开列表并生成 data/authenticated 的 posts-merged.jsonl 与 index.html
archive *args:
    npm run archive -- {{ args }}

# 预览归档删除残留；传 --apply 执行清理
cleanup-deleted *args:
    npm run cleanup-deleted -- {{ args }}

# 在 127.0.0.1 提供离线归档，默认目录 data/authenticated，端口 ARCHIVE_PORT（33333）
server *args:
    npm run server -- {{ args }}

# 用 Firecrawl 抓取公开 GET JSON；需要 FIRECRAWL_API_KEY，媒体仍直连下载
crawl-firecrawl *args:
    npm run crawl:firecrawl -- {{ args }}

# 统计帖子、评论、用户、媒体和话题，写入 <目录>/stats.json
stats out='data':
    npm run stats -- --out {{ out }}

# 按 Conventional Commits 提升版本号
release *args:
    npm run release -- {{ args }}

# 发布前构建；npm publish 会自动执行这条
prepublish:
    npm run prepublishOnly
