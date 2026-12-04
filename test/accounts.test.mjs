import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { SteamRuntime } from '../src/runtime.mjs'
import { round2 } from '../src/range.mjs'

const inputDir = fileURLToPath(new URL('../inputs/', import.meta.url))

async function seeded() {
  return SteamRuntime.fromDirectory(inputDir)
}

test('V-A 凭据按 accounts/consumption 原样入账且不可变', async () => {
  const rt = await seeded()
  const v = rt.ledger.vouchers.get('V-A')
  assert.equal(v.order, 'A7')
  assert.equal(v.claimMJ, 86)
  assert.equal(v.at, 157)
  assert.equal(v.receivedAt, 160)
  assert.equal(v.sourceBatch, 'r7')
  assert.equal(v.status, 'consumed')
  assert.equal(v.immutable, true)
})

test('更正结算给出更正前支持与更正后较低份额/账差', async () => {
  const rt = await seeded()
  const s = rt.ledger.computeCorrectionSettlement(rt.store, 'V-A')
  assert.equal(s.preCorrection.supportedAtBooking, true)
  assert.deepEqual([s.preCorrection.provableLowerMJ, s.preCorrection.claimMJ], [127.3, 86])
  assert.equal(s.postCorrection.provableLowerMJ, 60.8)
  assert.equal(s.postCorrection.provableCeilingMJ, 77.7)
  assert.equal(s.differenceMJ, 25.2)
  assert.equal(s.postCorrection.uncoveredAtCeilingMJ, 8.3)
})

test('adjust 路径：按可证明较低份额办理账差，A7 认可余额降到 60.8', async () => {
  const rt = await seeded()
  const { adjustment } = rt.ledger.applyAdjustment(rt.store, { voucherId: 'V-A', at: 209, approvedBy: 'A7-主管' })
  assert.equal(adjustment.deltaMJ, -25.2)
  assert.equal(adjustment.basisBatch, 'r7c')
  const bal = rt.ledger.orderBalance('A7')
  assert.equal(bal.recognizedMJ, 60.8) // 86 - 25.2
  assert.equal(rt.ledger.vouchers.get('V-A').settlement.mode, 'adjust')
  // 凭据本身仍是 86 已消耗
  assert.equal(rt.ledger.vouchers.get('V-A').claimMJ, 86)
})

test('makeup 路径：无原厂认可拒绝补配；认可后从 BK-CERT 池补 25.2，余额回到 86', async () => {
  const rt = await seeded()
  assert.throws(() => rt.ledger.applyMakeup(rt.store, { voucherId: 'V-A', at: 209 }), /原厂认可/)
  const result = rt.ledger.applyMakeup(rt.store, {
    voucherId: 'V-A', at: 209, approvedBy: 'A7-染整值班主管'
  })
  assert.equal(result.allocation.mj, 25.2)
  assert.equal(result.allocation.poolId, 'BK-CERT')
  assert.equal(rt.ledger.reserveRemainingMJ('BK-CERT'), 49.8)
  assert.equal(rt.ledger.orderBalance('A7').recognizedMJ, 86)
  assert.equal(rt.ledger.vouchers.get('V-A').settlement.makeupAllocationId, result.allocation.id)
})

test('保留量池超额核发被拒绝，且已用凭据批次链不会成为其他客户的候选', async () => {
  const rt = await seeded()
  rt.ledger.applyMakeup(rt.store, { voucherId: 'V-A', at: 209, approvedBy: 'A7' }) // 25.2
  assert.throws(
    () => rt.ledger.allocateReserve({ poolId: 'BK-CERT', order: 'B8', mj: 60, at: 210 }),
    /余额 49.8 MJ 不足 60 MJ/
  )
  const consumed = rt.ledger.consumedBatchIds(rt.store)
  assert.ok(consumed.has('r7'))
  assert.ok(consumed.has('r7c'))
  // B8 在 D5 合同窗口的清洁候选中必须排除 r7/r7c
  const { buildClaimEvidence } = await import('../src/provenance.mjs')
  const order = rt.site.order('B8')
  const ev = buildClaimEvidence(rt.store, order, order.window, { consumedBatchIds: consumed })
  assert.deepEqual(ev.cleanCandidates.map((c) => c.batchId), [])
})

test('批次核发受保守可认证量约束，且 F 不能认领低碳', async () => {
  const rt = await seeded()
  rt.ingest({ receivedAt: 206, device: 'R', type: 'delivery', payload: { id: 'r8', from: 170, to: 186, massKg: [42, 48], profile: 'p2' } })
  const alloc = rt.ledger.allocateBatch(rt.store, { batchId: 'r8', order: 'B8', mj: 56, at: 206 })
  assert.equal(alloc.mj, 56)
  assert.equal(rt.ledger.batchAllocatedMJ('r8'), 56)
  assert.throws(
    () => rt.ledger.allocateBatch(rt.store, { batchId: 'r8', order: 'B8', mj: 30, at: 207 }),
    /保守可证明热量 84 MJ，已核发 56/
  )
  assert.throws(
    () => rt.ledger.allocateBatch(rt.store, { batchId: 'f0', order: 'C9', mj: 10, at: 207 }),
    /不能认领低碳份额/
  )
})
