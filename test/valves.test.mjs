import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ValveRegistry } from '../src/valves.mjs'
import { loadInputs } from '../inspect-inputs.mjs'
import { fileURLToPath } from 'node:url'

const inputDir = fileURLToPath(new URL('../inputs/', import.meta.url))

async function v4Registry() {
  const { events } = await loadInputs(inputDir)
  const valves = new ValveRegistry()
  for (const e of events.filter((e) => e.type === 'position')) valves.ingest(e)
  return valves
}

test('V4 复位后以最新 boot v9 的最晚观测帧为当前状态', async () => {
  const valves = await v4Registry()
  const cur = valves.current('V4')
  assert.equal(cur.boot, 'v9')
  assert.equal(cur.state, 'closed')
  assert.equal(cur.at, 186)
  assert.equal(cur.cmd, 'x7')
  assert.equal(valves.latestBoot.get('V4'), 9)
})

test('旧 boot v8 的迟到帧（at=97, receivedAt=179）原样留存但标记 stale', async () => {
  const valves = await v4Registry()
  assert.equal(valves.frames('V4').length, 3)
  assert.equal(valves.staleReports.length, 1)
  const stale = valves.staleReports[0]
  assert.equal(stale.boot, 'v8')
  assert.equal(stale.at, 97)
  assert.equal(stale.receivedAt, 179)
  assert.equal(stale.reason, 'older-boot-generation')
  // 当前状态不被旧帧覆盖
  assert.equal(valves.current('V4').at, 186)
})

test('命令确认只认当前 boot 且观测时间不早于命令发出的目标帧', async () => {
  const valves = await v4Registry()
  // x7 关闭命令在 146 已有 moving，186 才 closed
  const confirmed = valves.confirmCommand('V4', { id: 'x7', target: 'closed', issuedAt: 146 })
  assert.equal(confirmed.confirmed, true)
  assert.equal(confirmed.evidence.at, 186)
  // 命令晚于闭合反馈则不算
  const tooLate = valves.confirmCommand('V4', { id: 'x7', target: 'closed', issuedAt: 190 })
  assert.equal(tooLate.confirmed, false)
  // 旧命令 x5 属于 v8，不能确认当前代际
  const oldCmd = valves.confirmCommand('V4', { id: 'x5', target: 'closed', issuedAt: 90 })
  assert.equal(oldCmd.confirmed, false)
})

test('乱序到达的新 boot 帧仍能建立新代际', () => {
  const v = new ValveRegistry()
  v.ingest({ receivedAt: 100, device: 'VZ', type: 'position', payload: { cmd: 'c1', state: 'open', at: 99, boot: 'v1' } })
  v.ingest({ receivedAt: 101, device: 'VZ', type: 'position', payload: { cmd: 'c2', state: 'moving', at: 100, boot: 'v2' } })
  v.ingest({ receivedAt: 102, device: 'VZ', type: 'position', payload: { cmd: 'c1', state: 'closed', at: 50, boot: 'v1' } }) // 迟到旧代
  assert.equal(v.current('VZ').boot, 'v2')
  assert.equal(v.current('VZ').state, 'moving')
  assert.equal(v.staleReports.length, 1)
})
