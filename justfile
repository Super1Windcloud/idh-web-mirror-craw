set windows-shell := ["pwsh", "-NoLogo", "-Command"]
set dotenv-load := true

# 列出全部命令
default:
    @just --list

# TypeScript 类型检查，不写出文件
typecheck:
    npm run typecheck

# 默认运行一轮测试，传 --watch 持续监听
test mode='' *args:
    npm test -- {{ if mode == "run" { "" } else { mode } }} {{ args }}

# 按 .env 账号密码登录并回写 token。验证码图片交给 grok CLI 识别，失败且在交互终端时再手工输入
login *sites:
    npm run login -- {{ sites }}

# 请求 user/userInfo，校验 IDH166_AUTH_TOKEN 与 YQ141_AUTH_TOKEN 是否仍可用
check-tokens:
    npm run check-tokens

# 请求两个站的主列表第 1 页，打印页数、总帖子数、每页条数和当前页
list-pages *args:
    npm run list-pages -- {{ args }}

# 默认检查一次，传 --watch 每 10 分钟检查；到期前 30 分钟重新登录并写回 .env
refresh-tokens *args:
    npm run refresh-tokens -- {{ args }}

# 登记 Windows 计划任务：每天北京时间 00:00、08:00 和 16:00 执行增量归档。运行前 token 缺失、被拒绝或 8 小时内到期时自动登录。--show 查看，--remove 删除
schedule-crawl *args:
    npm run schedule-crawl -- {{ args }}

# 登记 Windows 计划任务：每天北京时间 00:00、08:00 和 16:00 核对删除记录的 contentKey
schedule-deleted-content-key *args:
    npm run schedule-deleted-content-key -- {{ args }}

# 全量抓取列表、详情和正文图片，默认按 data/.archive-layout 续爬并发布
crawl *args:
    npm run crawl -- {{ args }}

# 只补没有的帖子；编号还在但字段变了则另存为新帖，旧帖保留。删除去重要编号和字段都对上。不改列表缓存
crawl-incremental *args:
    npm run crawl:incremental -- {{ args }}

# 刷新公开列表并在当前归档生成 posts-merged.jsonl 与 index.html
archive *args:
    npm run archive -- {{ args }}

# 预览归档删除残留；传 --apply 执行清理
cleanup-deleted *args:
    npm run cleanup-deleted -- {{ args }}

# 在 127.0.0.1 持续提供当前归档，端口 ARCHIVE_PORT（33333），按 Ctrl+C 停止
server *args:
    npm run server -- {{ args }}

# 默认统计当前归档，可指定其他目录
stats out='':
    npm run stats{{ if out == "" { "" } else { " -- --out " + quote(out) } }}
