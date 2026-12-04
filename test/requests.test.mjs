import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { SteamRuntime } from '../src/runtime.mjs'

const inputDir = fileURLToPath(new URL('../inputs/', import.meta.url))

async function seeded() {
  return SteamRuntime.fromDirectory(inputDir)
}

test('B8 认领申请受理时：受理 205、到厂见证 201；清洁批次证据未到 -> pending-evidence', async () => {
  const rt = await seeded()
  const req = rt.submitRequest({ id: 'REQ-B8-01', kind: 'claim', order: 'B8', detail: { claimMJ: 56 } }, 205)
  assert.equal(req.status, 'pending-evidence')
  assert.equal(req.acceptedAt, 205)
  assert.equal(req.adjudication.witnessedAt, 201) // d51.to
  assert.equal(req.adjudication.firstWitnessAt, 201)
  assert.deepEqual(req.adjudication.delivery.heatMJ, [80, 123.2])
  assert.equal(req.adjudication.reserveAssessment.coversRequested, true) // BK 池 75
  assert.equal(req.adjudication.reserveAssessment.soleSourceFeasible, false) // BK 3 < 5
  assert.equal(rt.ledger.allocations.size, 0) // 不自动动用保留量
})

test('r8 补报后重新核发：56 MJ 发到 r8，受理与见证时间分别留痕', async () => {
  const rt = await seeded()
  const req = rt.submitRequest({ id: 'REQ-B8-02', kind: 'claim', order: 'B8', detail: { claimMJ: 56 } }, 205)
  rt.ingest({ receivedAt: 206, device: 'R', type: 'delivery', synthetic: true, payload: { id: 'r8', from: 170, to: 186, massKg: [42, 48], profile: 'p2' } })
  rt.reevaluate(req.id, 206)
  assert.equal(req.status, 'approved')
  assert.equal(req.adjudication.decision, 'approved')
  assert.equal(req.adjudication.allocatedAgainst.batchId, 'r8')
  assert.equal(req.adjudication.allocationId, 'ALLOC-001')
  assert.equal(req.acceptedAt, 205)
  assert.equal(req.adjudication.witnessedAt, 201)
  assert.ok(req.history.some((h) => h.action === 're-evaluate'))
  assert.equal(rt.ledger.orderBalance('B8').recognizedMJ, 56)
})

test('值班员可显式从 BK 保留池核发认领，池余额与实物上限分别约束', async () => {
  const rt = await seeded()
  const req = rt.submitRequest({ id: 'REQ-B8-03', kind: 'claim', order: 'B8', detail: { claimMJ: 56 } }, 205)
  rt.issueClaimFromReserve(req.id, { at: 207, approvedBy: '值班员小赵' })
  assert.equal(req.status, 'approved')
  assert.equal(req.adjudication.decision, 'approved-reserve')
  assert.equal(rt.ledger.reserveRemainingMJ('BK-CERT'), 19) // 75-56
  assert.equal(rt.ledger.orderBalance('B8').recognizedMJ, 56)
})

test('C9 改约延长窗口到 230 被批准并在运行时生效，输入文件不被改写', async () => {
  const rt = await seeded()
  const req = rt.submitRequest({ id: 'REQ-C9-CHG', kind: 'change', order: 'C9', detail: { to: 230 } }, 216)
  assert.equal(req.status, 'changed')
  assert.equal(req.adjudication.decision, 'approved')
  assert.equal(req.adjudication.applied, true)
  assert.equal(rt.effectiveOrder('C9').to, 230)
  assert.equal(rt.site.order('C9').to, 222) // 原始资料不变
  // 延长段补报 d62 后可核对见证
  rt.ingest({ receivedAt: 228, device: 'D6', type: 'flow', payload: { id: 'd62', from: 223, to: 229, kgS: [2.5, 3.5], pBar: [4.9, 5.2], tempC: [144, 149] } })
  const bundle = rt._witnessBundle(rt.effectiveOrder('C9'))
  assert.equal(bundle.witnesses.latestWitnessAt, 229)
  assert.ok(bundle.witnesses.compliance.every((c) => c.compliance === 'guaranteed'))
})

test('用汽申请按已承诺容量+管段上限核发，超限被拒', async () => {
  const rt = await seeded()
  // A7 合同 min 5；同 D4 无其他承诺；D4 经 M 上限 12
  const ok = rt.submitRequest({ id: 'REQ-SUP-OK', kind: 'supply', order: 'A7', detail: { at: undefined } }, 100)
  // 注意：A7 窗口 [120,182]，申请时刻 100 不影响容量核算
  assert.equal(ok.status, 'approved')
  assert.equal(ok.adjudication.capacity.headroomKgS, 7) // 12 - 5
  // 超大申请放在无表计见证的未来窗口，先走容量核算：D4 经 M 上限 12
  const big = rt.submitRequest({ id: 'REQ-SUP-BIG', kind: 'supply', order: 'A7', detail: { from: 300, to: 320, minKgS: 13 } }, 299)
  assert.equal(big.status, 'rejected')
  assert.match(big.adjudication.reasons[0], /容量不足/)
  // 与已见证流量冲突的超大流量会被品级/流量证据拦截
  const impossible = rt.submitRequest({ id: 'REQ-SUP-IMPOS', kind: 'supply', order: 'A7', detail: { minKgS: 13 } }, 100)
  assert.equal(impossible.status, 'rejected')
  assert.match(impossible.adjudication.reasons[0], /不满足品级/)
})

test('新客户无合同记录时用汽申请可带窗口与品级，并做容量核算', async () => {
  const rt = await seeded()
  const req = rt.submitRequest({
    id: 'REQ-NEW-1', kind: 'supply', order: 'C9',
    detail: { from: 240, to: 260, minKgS: 2, grade: 'L' }
  }, 238)
  // C9 改约未发生时其原窗口 [166,222] 与 [240,260] 不重叠，D6 容量 11
  assert.equal(req.status, 'approved')
  assert.equal(req.adjudication.capacity.lineMaxKgS, 11)
})
