import assert from 'node:assert/strict'
import { test } from 'node:test'
import { R, addR, mulR, intersectR, thresholdStatus, round2 } from '../src/range.mjs'

test('区间加减乘保持边界顺序', () => {
  assert.deepEqual(addR(R(8, 17), R(5, 8)), [13, 25])
  assert.deepEqual(mulR([32, 37], [1.9, 2.1]), [60.8, 77.7])
  assert.equal(round2(67 * 1.9), 127.3)
})

test('区间相交与阈值判定保留重叠状态', () => {
  assert.deepEqual(intersectR([118, 154], [120, 125]), [120, 125])
  assert.equal(intersectR([90, 108], [193, 201]), null)
  assert.equal(thresholdStatus([145, 152], 151), 'range') // D4 温度跨 S 阈值
  assert.equal(thresholdStatus([152, 156], 151), 'ok')
  assert.equal(thresholdStatus([143, 148], 151), 'fail')
  assert.equal(thresholdStatus([5, 6], 5), 'ok') // 下界恰好等于合同最小
})

test('非法区间被拒绝', () => {
  assert.throws(() => R(9, 8), /非法区间/)
})
