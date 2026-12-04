#!/usr/bin/env node
// 本地联调命令行：剧情回放、状态快照、请求受理、账差结算、切换规划、启动 HTTP 服务。
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { loadInputs } from '../inspect-inputs.mjs'
import { SteamRuntime } from './runtime.mjs'
import { runNarrative, renderTextReport } from './scenario.mjs'

function parseArgs(argv) {
  const args = { _: [], flags: {} }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        args.flags[key] = true
      } else {
        args.flags[key] = next
        i += 1
      }
    } else {
      args._.push(a)
    }
  }
  return args
}

function outJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const command = args._[0] ?? 'narrative'
  const dir = resolve(args.flags.dir ?? new URL('../inputs/', import.meta.url).pathname)

  if (command === 'inspect') {
    const { site, events } = await loadInputs(args._[1] ? resolve(args._[1]) : dir)
    console.log(JSON.stringify({ sections: Object.keys(site), frames: events.length, devices: [...new Set(events.map((e) => e.device))].sort() }, null, 2))
    return
  }

  if (command === 'narrative') {
    const { report } = await runNarrative({ directory: dir })
    if (args.flags.json) outJson(report)
    else console.log(renderTextReport(report))
    const failed = Object.entries(report.invariants).filter(([, ok]) => !ok)
    if (failed.length) {
      console.error(`\n[cli] 不变量未全部满足：${failed.map(([k]) => k).join(', ')}`)
      process.exitCode = 1
    }
    return
  }

  if (command === 'state') {
    const runtime = await SteamRuntime.fromDirectory(dir)
    outJson(runtime.snapshot())
    return
  }

  if (command === 'request') {
    const runtime = await SteamRuntime.fromDirectory(dir)
    const kind = String(args.flags.kind ?? 'claim')
    const at = Number(args.flags.at ?? runtime.now)
    const detail = {}
    if (args.flags.mj != null) detail.claimMJ = Number(args.flags.mj)
    if (args.flags.from != null) detail.from = Number(args.flags.from)
    if (args.flags.to != null) detail.to = Number(args.flags.to)
    if (args.flags['min-kg-s'] != null) detail.minKgS = Number(args.flags['min-kg-s'])
    if (args.flags.grade) detail.grade = String(args.flags.grade)
    const req = runtime.submitRequest({
      id: args.flags.id ? String(args.flags.id) : undefined,
      kind, order: args.flags.order ? String(args.flags.order) : null,
      detail
    }, at)
    outJson(req)
    return
  }

  if (command === 'settle') {
    const runtime = await SteamRuntime.fromDirectory(dir)
    const result = runtime.settleVoucher({
      voucherId: String(args.flags.voucher ?? 'V-A'),
      choice: String(args.flags.choice ?? 'makeup'),
      approvedBy: args.flags.approve ? String(args.flags.approve) : undefined,
      at: Number(args.flags.at ?? runtime.now),
      amountMJ: args.flags['amount-mj'] != null ? Number(args.flags['amount-mj']) : null
    })
    outJson(result)
    return
  }

  if (command === 'plan') {
    const runtime = await SteamRuntime.fromDirectory(dir)
    const plan = runtime.planSwitch({
      device: String(args.flags.device ?? 'V5'),
      target: String(args.flags.target ?? 'open'),
      issuedAt: Number(args.flags.at ?? runtime.now),
      cmdId: args.flags.cmd ? String(args.flags.cmd) : undefined,
      mode: String(args.flags.mode ?? 'additive')
    })
    outJson(plan)
    return
  }

  if (command === 'serve') {
    const { startServer } = await import('../server.mjs')
    await startServer({ port: Number(args.flags.port ?? process.env.PORT ?? 8787), directory: dir })
    return
  }

  console.error(`未知命令：${command}
可用命令：
  narrative [--json] [--dir DIR]   运行完整本地联调剧情并打印报告
  state [--dir DIR]                输出当前运行时快照 JSON
  inspect [DIR]                    查看随仓资料段/来件数/设备
  request --order B8 --kind claim --mj 56 [--at 205]
  settle --voucher V-A --choice adjust|makeup [--approve 名称] [--at 209]
  plan --device V5 --target open --at 220 [--cmd k1]
  serve [--port 8787]              启动 HTTP API 与联调面板`)
  process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error?.stack ?? error.message ?? error)
    process.exitCode = 1
  })
}
