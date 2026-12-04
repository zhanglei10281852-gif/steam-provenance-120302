// 客户请求：用汽申请、低碳认领、改约。
// 每条请求同时记录受理时间 acceptedAt（系统/值班员收件）与到厂见证 witnessedAt
// （表计区间或 adoption 反馈的设备观测时间），二者来源不同，不得混同。

import { R, round2, intersectR } from './range.mjs'

export class RequestStore {
  constructor() {
    this.requests = new Map()
    this.seq = 0
  }

  create(input, at) {
    this.seq += 1
    const id = input.id ?? `REQ-${String(this.seq).padStart(4, '0')}`
    if (this.requests.has(id)) throw new Error(`请求已存在：${id}`)
    const req = {
      id,
      kind: input.kind, // 'supply' | 'claim' | 'change'
      order: input.order ?? null,
      customer: input.customer ?? null,
      at, // 提交/受理场景时间
      acceptedAt: at,
      status: 'accepted', // accepted | adjudicated | approved | rejected | pending-evidence | changed
      detail: input.detail ?? {},
      adjudication: null,
      history: [{ at, action: 'accepted', note: input.note ?? '申请受理' }]
    }
    this.requests.set(id, req)
    return req
  }

  get(id) {
    return this.requests.get(id)
  }

  list() {
    return [...this.requests.values()]
  }

  addHistory(req, at, action, note) {
    req.history.push({ at, action, note })
  }
}

// 汇总订单支线上的到厂见证：flow 区间 + adoption 接入反馈
export function collectWitnesses(runtime, order) {
  const lineId = order.line
  const window = order.window
  const readings = runtime.readings
    .filter((r) => r.device === lineId || r.line === lineId)
    .map((r) => ({ ...r }))
    .filter((r) => {
      const w = R(r.from, r.to)
      return intersectR(w, window) !== null
    })
    .sort((a, b) => a.from - b.from)
  const adoptions = runtime.adoptions
    .filter((a) => a.order === order.id)
    .sort((a, b) => a.at - b.at)
  const compliance = readings.map((r) => {
    const evalResult = runtime.site.evaluateReading(order, r)
    return { readingId: r.id, interval: [r.from, r.to], receivedAt: r.receivedAt, ...evalResult }
  })
  const witnessTimes = [
    ...readings.map((r) => r.to), // 区间结束代表该段到厂计量完成
    ...adoptions.map((a) => a.at)
  ]
  return {
    readings,
    adoptions,
    compliance,
    firstWitnessAt: witnessTimes.length ? Math.min(...witnessTimes) : null,
    latestWitnessAt: witnessTimes.length ? Math.max(...witnessTimes) : null
  }
}

// 表计区间合计送达质量/热量（区间互不重叠时直接相加；重叠时保留提示）
export function witnessedHeat(runtime, order, witnesses = collectWitnesses(runtime, order)) {
  let mass = [0, 0]
  const perWindow = []
  let overlapping = false
  for (const r of witnesses.readings) {
    const m = BatchStoreMass(r)
    const heat = runtime.store.heatRangeMJ({ massKg: m }, order.grade) // heatRangeMJ 只依赖 massKg
    mass = [mass[0] + m[0], mass[1] + m[1]]
    perWindow.push({ id: r.id, interval: [r.from, r.to], massKg: [round2(m[0]), round2(m[1])], heatMJ: [round2(heat[0]), round2(heat[1])] })
  }
  for (let i = 1; i < witnesses.readings.length; i += 1) {
    if (witnesses.readings[i].from < witnesses.readings[i - 1].to) overlapping = true
  }
  const enthalpy = R(...runtime.site.grade(order.grade).netEnthalpyMJPerKg)
  const totalHeat = [mass[0] * enthalpy[0], mass[1] * enthalpy[1]]
  return {
    massKg: [round2(mass[0]), round2(mass[1])],
    heatMJ: [round2(totalHeat[0]), round2(totalHeat[1])],
    provableMJ: round2(totalHeat[0]),
    perWindow,
    overlappingWindows: overlapping
  }
}

function BatchStoreMass(reading) {
  const seconds = reading.to - reading.from
  return [reading.kgS[0] * seconds, reading.kgS[1] * seconds]
}

// 同一路径/支线上与给定窗口重叠的已承诺合同最小流量合计（按实际合同，含改约覆盖）
export function committedFlowOnLine(runtime, lineId, window, excludeOrderId = null) {
  const commitments = []
  for (const [id, rec] of runtime.site.orders) {
    if (id === excludeOrderId) continue
    const effective = runtime.effectiveOrder(id)
    if (effective.line !== lineId) continue
    if (intersectR(effective.window, window)) {
      commitments.push({ order: id, minKgS: effective.minKgS, window: [effective.from, effective.to] })
    }
  }
  return {
    commitments,
    totalMinKgS: round2(commitments.reduce((s, c) => s + c.minKgS, 0))
  }
}
