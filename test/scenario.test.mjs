import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runNarrative } from '../src/scenario.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

test('完整剧情：所有关键不变量成立，关键数值与资料一致', async () => {
  const { runtime, report } = await runNarrative()
  assert.equal(runtime.rawEvents.length, 21) // 13 种子 + 8 合成
  for (const [key, ok] of Object.entries(report.invariants)) {
    assert.ok(ok, `不变量失败：${key}`)
  }

  // 时间双轨：B8 受理 205 早于其申请所依据的 d51 到厂见证? 不——见证 201 早于受理；
  // 而 d52 见证延续到 218。系统同时保留 acceptedAt 与 witnessedAt。
  const b8 = report.b8Request
  assert.equal(b8.acceptedAt, 205)
  assert.equal(b8.adjudication.witnessedAt, 201)
  assert.equal(b8.status, 'approved')
  assert.equal(b8.adjudication.allocationId, 'ALLOC-001')
  assert.equal(b8.adjudication.allocatedAgainst.batchId, 'r8')

  // A7 更正结算与补配
  const s = report.settlementA7
  assert.equal(s.preCorrection.claimMJ, 86)
  assert.equal(s.postCorrection.provableLowerMJ, 60.8)
  assert.equal(s.differenceMJ, 25.2)
  const a7Alloc = report.carbon.allocations.find((a) => a.order === 'A7' && a.kind === 'reserve-claim')
  assert.equal(a7Alloc.mj, 25.2)
  assert.equal(a7Alloc.approvedBy, 'A7-染整值班主管')
  const adj = report.carbon.adjustments[0]
  assert.equal(adj.id, 'ADJ-001')
  assert.equal(adj.deltaMJ, -25.2)
  assert.equal(adj.makeupAllocationId, 'ALLOC-002')
  assert.equal(report.carbon.reservePools['BK-CERT'].remainingMJ, 49.8)

  // 凭据不可转让：B8 分配不引用 r7/V-A
  const b8Alloc = report.carbon.allocations.find((a) => a.id === 'ALLOC-001')
  assert.equal(b8Alloc.batchId, 'r8')
  assert.equal(b8Alloc.order, 'B8')
  assert.equal(report.carbon.vouchers[0].id, 'V-A')

  // C9 改约生效且有延长段见证
  assert.equal(report.c9ChangeRequest.status, 'changed')
  assert.equal(runtime.effectiveOrder('C9').to, 230)
  const c9 = report.orders.find((o) => o.orderId === 'C9')
  assert.equal(c9.latestWitnessAt, 229)

  // 阀门复位与切换确认
  assert.equal(report.valves.V4.current.state, 'closed')
  assert.equal(report.valves.V4.current.boot, 'v9')
  assert.equal(report.valves.V4.stale[0].boot, 'v8')
  assert.equal(report.switchDrill.beforeConfirmation.decision, 'hold')
  assert.equal(report.switchDrill.afterConfirmation.decision, 'go')
  assert.equal(report.switchDrill.afterConfirmation.constraints.find((c) => c.code === 'field-confirmed').evidence.at, 231)

  // 混汽候选保留三版记录
  assert.deepEqual(report.mixing.candidateBatches.map((c) => c.batchId).sort(), ['f0', 'r7', 'r7c'])

  // 总管读数折算热量：m8 [140,150] 10s × [9,10] kg/s × S 焓 -> [180,220] MJ
  const m8 = report.mainHeader.find((m) => m.id === 'm8')
  assert.deepEqual(m8.massKg, [90, 100])
  assert.deepEqual(m8.heatSMJ, [180, 220])
  assert.equal(m8.gradeSCompliance, 'guaranteed')
  assert.ok(report.invariants.a7SupplyStillCompliant)
})

test('CLI narrative --json 退出码 0 且输出含全部不变量', () => {
  const result = spawnSync(process.execPath, [new URL('../src/cli.mjs', import.meta.url).pathname, 'narrative', '--json'], { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(Object.keys(report.invariants).length, 10)
  assert.ok(Object.values(report.invariants).every(Boolean))
})

test('CLI narrative 文本报告包含关键情节与数值', () => {
  const result = spawnSync(process.execPath, [new URL('../src/cli.mjs', import.meta.url).pathname, 'narrative'], { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  for (const fragment of ['REQ-B8-CLAIM-01', '60.8', '25.2', 'BK-CERT', 'older-boot-generation', '现场确认前规划: hold', '结论 go', 'r7c']) {
    assert.ok(result.stdout.includes(fragment), `报告应包含 ${fragment}`)
  }
})
