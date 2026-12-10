import process from 'node:process'
import { main } from './schedule/schedule-deleted-content-key.ts'

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : '登记删除记录核对定时任务失败')
    process.exitCode = 1
  })
