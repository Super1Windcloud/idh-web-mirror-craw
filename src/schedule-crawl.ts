import process from 'node:process'
import { main } from './schedule/schedule-crawl.ts'

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : '登记增量归档定时任务失败')
    process.exitCode = 1
  })
