// 区间运算：所有测量值与派生量都保留 [lo, hi] 有依据范围，不塌缩成点值。
// 时间轴为场景秒（整数），质量 kg、流量 kg/s、压力 bar、温度 °C、热量 MJ。

export function R(lo, hi) {
  const a = Number(lo)
  const b = Number(hi)
  if (!Number.isFinite(a) || !Number.isFinite(b) || a > b) {
    throw new RangeError(`非法区间 [${lo}, ${hi}]`)
  }
  return [a, b]
}

export const rLo = (r) => r[0]
export const rHi = (r) => r[1]
export const rMid = (r) => (r[0] + r[1]) / 2
export const rWidth = (r) => r[1] - r[0]

export function addR(...rs) {
  return rs.reduce((acc, r) => [acc[0] + r[0], acc[1] + r[1]], [0, 0])
}

export function scaleR(r, k) {
  return k >= 0 ? [r[0] * k, r[1] * k] : [r[1] * k, r[0] * k]
}

// 非负区间相乘（质量×焓、流量×时长等）
export function mulR(a, b) {
  return [a[0] * b[0], a[1] * b[1]]
}

export function intersectR(a, b) {
  const lo = Math.max(a[0], b[0])
  const hi = Math.min(a[1], b[1])
  return lo <= hi ? [lo, hi] : null
}

export function overlapR(a, b) {
  return intersectR(a, b) !== null
}

// 多个区间的并集外包络
export function envelopeR(rs) {
  if (rs.length === 0) return null
  return [Math.min(...rs.map((r) => r[0])), Math.max(...rs.map((r) => r[1]))]
}

// 区间与阈值的关系：ok=下界已满足；range=范围跨过阈值（证据重叠，保留）；fail=上界仍不足
export function thresholdStatus(r, min) {
  if (r[0] >= min) return 'ok'
  if (r[1] >= min) return 'range'
  return 'fail'
}

export function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

export function roundR(r, digits = 2) {
  const f = 10 ** digits
  return [Math.round(r[0] * f) / f, Math.round(r[1] * f) / f]
}

export function fmtR(r, digits = 2) {
  const [lo, hi] = roundR(r, digits)
  return `${lo}~${hi}`
}

export function approxEqual(a, b, eps = 1e-6) {
  return Math.abs(a - b) <= eps
}
