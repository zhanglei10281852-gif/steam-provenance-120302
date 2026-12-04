import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { SteamRuntime } from '../src/runtime.mjs'
import { round2, roundR } from '../src/range.mjs'

const inputDir = fileURLToPath(new URL('../inputs/', import.meta.url))

async function seeded() {
  return SteamRuntime.fromDirectory(inputDir)
}

test('路径时滞按实际路径求和：R→D4 与 R→D5 包络', async () => {
  const rt = await seeded()
  assert.deepEqual(rt.site.pathLag('D4', 'R'), [13, 25]) // M[8,17]+D4[5,8]
  assert.deepEqual(rt.site.pathLag('D5', 'R'), [19, 31]) // M[8,17]+D5[11,14]
  assert.deepEqual(rt.site.pathLag('D6', 'F'), [8, 10]) // F 直供
  assert.deepEqual(rt.site.arrivalEnvelope('D4', 'R', [105, 129]), [118, 154])
  assert.deepEqual(rt.site.arrivalEnvelope('D5', 'R', [105, 129]), [124, 160])
})

test('r7 更正链两版都保留，更正后热量低于 V-A 声称的 86 MJ', async () => {
  const rt = await seeded()
  const chain = rt.store.chain('r7').map((b) => b.id)
  assert.deepEqual(chain, ['r7', 'r7c'])
  const r7 = rt.store.get('r7')
  const r7c = rt.store.get('r7c')
  assert.equal(r7.supersededBy, 'r7c')
  assert.equal(r7c.replaces, 'r7')
  const oldHeat = rt.store.heatRangeMJ(r7, 'L')
  const newHeat = rt.store.heatRangeMJ(r7c, 'L')
  assert.deepEqual(roundR(oldHeat), [127.3, 147])
  assert.deepEqual(roundR(newHeat), [60.8, 77.7])
  assert.ok(86 > newHeat[1]) // 86 超出更正批次热量上界
  assert.equal(round2(newHeat[0]), 60.8) // 可证明的较低份额
  assert.equal(round2(86 - newHeat[0]), 25.2) // 账差
})

test('D4 d41 窗口同时可能来自 f0(F) 与 r7(R)，总管/支线不拆单一来源', async () => {
  const rt = await seeded()
  const candidates = rt.store.candidatesForLineWindow('D4', [120, 125])
  const ids = candidates.map((c) => c.batchId).sort()
  assert.deepEqual(ids, ['f0', 'r7', 'r7c'])
  assert.ok(candidates.every((c) => c.certainty === 'possible'))
  // r0 到达 D4 包络 [84,102]，不在该窗口
  assert.equal(rt.store.candidatesForLineWindow('D4', [120, 125]).some((c) => c.batchId === 'r0'), false)
  // D5 d51 [193,201] 与所有种子批次包络都不相交（需要后续仿真补报）
  assert.deepEqual(rt.store.candidatesForLineWindow('D5', [193, 201]), [])
  // D6 d61 [174,180] 与种子 f0 到 D6 包络 [100,118] 不相交（需后续补报批次）
  assert.deepEqual(rt.store.candidatesForLineWindow('D6', [174, 180]), [])
  // f0 在其真实到达包络窗口内可被 D6 考证
  assert.deepEqual(rt.store.candidatesForLineWindow('D6', [100, 118]).map((c) => c.batchId), ['f0'])
})

test('表计区间按品级焓折算送达热量', async () => {
  const rt = await seeded()
  const d51 = rt.readings.find((r) => r.id === 'd51')
  const heat = rt.store.heatFromReading(d51, 'S')
  assert.deepEqual(roundR(heat), [80, 123.2]) // 5~7 kg/s × 8s × [2.0,2.2]
  const d41 = rt.readings.find((r) => r.id === 'd41')
  assert.deepEqual(roundR(rt.store.heatFromReading(d41, 'L')), [47.5, 63])
})

test('碳因子阈值判定：R/BK 低碳，F 非低碳', async () => {
  const rt = await seeded()
  assert.equal(rt.site.carbonEligibility('R').status, 'low-carbon')
  assert.equal(rt.site.carbonEligibility('BK').status, 'low-carbon')
  assert.equal(rt.site.carbonEligibility('F').status, 'fossil')
})

test('品级符合性保留范围重叠：d41 对 L 保证、对 S 仅重叠', async () => {
  const rt = await seeded()
  const a7 = rt.site.order('A7')
  const d41 = rt.readings.find((r) => r.id === 'd41')
  const resultL = rt.site.evaluateReading(a7, d41)
  assert.equal(resultL.compliance, 'guaranteed')
  const resultS = rt.site.evaluateReading(rt.site.order('B8'), d41)
  // D4 温度 [145,152] 跨过 S 的 151 下限
  assert.equal(resultS.compliance, 'overlap')
  const d51 = rt.readings.find((r) => r.id === 'd51')
  assert.equal(rt.site.evaluateReading(rt.site.order('B8'), d51).compliance, 'guaranteed')
  const d61 = rt.readings.find((r) => r.id === 'd61')
  assert.equal(rt.site.evaluateReading(rt.site.order('C9'), d61).compliance, 'guaranteed')
})

test('物理容量取热源与管段上限最小值', async () => {
  const rt = await seeded()
  assert.equal(rt.site.physicalCapacityKgS('D5', 'BK'), 3) // BK max 3 最小
  assert.equal(rt.site.physicalCapacityKgS('D5', 'R'), 8) // R 8 < M 12
  assert.equal(rt.site.physicalCapacityKgS('D6', 'F'), 11) // F 11；D6 无上限
})
