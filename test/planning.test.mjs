import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { SteamRuntime } from '../src/runtime.mjs'

const inputDir = fileURLToPath(new URL('../inputs/', import.meta.url))

async function seeded() {
  return SteamRuntime.fromDirectory(inputDir)
}

test('V5 开启切换：现场反馈前 hold 且阻断原因是现场确认缺失', async () => {
  const rt = await seeded()
  const plan = rt.planSwitch({ device: 'V5', target: 'open', issuedAt: 220, cmdId: 'k1', mode: 'additive' })
  assert.equal(plan.decision, 'hold')
  assert.equal(plan.safe, false)
  assert.ok(plan.constraints.some((c) => c.code === 'field-confirmation-pending' && c.level === 'block'))
  // 在运窗口：B8(D5, 至245) 与 C9(D6, 至222)
  assert.deepEqual(plan.activeOrders.map((o) => o.orderId).sort(), ['B8', 'C9'])
  // BK 叠加余量按种子态最新 M 读数 m8 峰值上界 10 折算：12-10=2 kg/s
  const throttle = plan.constraints.find((c) => c.code === 'backup-throttled-by-header')
  assert.equal(throttle.allowedAddKgS, 2)
  assert.deepEqual(throttle.latestMFlowKgS, [9, 10])
})

test('V5 当前 boot open 反馈到达后规划 go，确认证据来自设备观测时间', async () => {
  const rt = await seeded()
  rt.ingest({ receivedAt: 225, device: 'V5', type: 'position', payload: { cmd: 'k1', state: 'moving', at: 224, boot: 'v1' } })
  rt.ingest({ receivedAt: 233, device: 'V5', type: 'position', payload: { cmd: 'k1', state: 'open', at: 231, boot: 'v1' } })
  const plan = rt.planSwitch({ device: 'V5', target: 'open', issuedAt: 220, cmdId: 'k1', mode: 'additive' })
  assert.equal(plan.decision, 'go')
  const confirmed = plan.constraints.find((c) => c.code === 'field-confirmed')
  assert.ok(confirmed)
  assert.equal(confirmed.evidence.at, 231)
  assert.equal(confirmed.evidence.boot, 'v1')
})

test('隔离型切换 V4/D4 在 A7 在运时：D6 不能作为合格独立支线（流量/品级证据不足）-> hold', async () => {
  const rt = await seeded()
  // 复用种子里 v9 的 x7 closed@186 反馈作为命令确认（命令发出 146）
  const plan = rt.planSwitch({ device: 'V4', target: 'closed', issuedAt: 146, cmdId: 'x7', mode: 'isolating' })
  assert.equal(plan.decision, 'hold')
  const block = plan.constraints.find((c) => c.code === 'no-independent-branch')
  assert.ok(block, '必须存在独立支线阻断项')
  const d6 = block.alternatives.find((a) => a.line === 'D6')
  assert.ok(d6)
  assert.equal(d6.qualified, false)
  // d61 流量下界 3 < A7 要求 5；且以 A7 的 L 级在 D6 有保证，但流量证据不足
  assert.equal(d6.hasFlowEvidence, false)
})

test('切换规划保留管内在途批次与混汽窗口', async () => {
  const rt = await seeded()
  // 在 r7 刚产出、尚未到达 D5 的时刻评估 D5 路径
  const plan = rt.planner.plan({ device: 'V5', target: 'open', issuedAt: 130, cmdId: 'k9', mode: 'additive' })
  const mix = plan.constraints.find((c) => c.code === 'in-flight-mixing')
  assert.ok(mix)
  const batchIds = mix.inFlight.map((b) => b.batchId)
  assert.ok(batchIds.includes('r7'))
  assert.equal(mix.mixingUntilS, 154) // r7 到 D4 最保守包络末端 129+25
})

test('未登记拓扑的阀门被拒绝', async () => {
  const rt = await seeded()
  assert.throws(() => rt.planSwitch({ device: 'VX', target: 'open', issuedAt: 1 }), /未登记拓扑/)
})
