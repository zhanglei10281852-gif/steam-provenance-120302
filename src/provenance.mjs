// 来源考证：批次（含 replaces 更正链）、管段时滞匹配、热量与碳因子区间折算。
// 原则：总管读数只给合计；来源判定只能得到“有依据的候选集”，更正前后分别留证。

import { R, addR, mulR, intersectR, roundR } from './range.mjs'

export class BatchStore {
  constructor(site) {
    this.site = site
    this.batches = new Map() // id -> batch
  }

  // 原样登记 delivery 来件；replaces 指向原区间，原批次保留并标记被更正
  ingestDelivery(event) {
    const p = event.payload
    const batch = {
      id: p.id,
      device: event.device, // 发送端即热源标识 R/F/BK
      source: event.device,
      receivedAt: event.receivedAt,
      from: p.from,
      to: p.to,
      interval: R(p.from, p.to),
      massKg: R(...p.massKg),
      profile: p.profile ?? null,
      replaces: p.replaces ?? null,
      synthetic: event.synthetic === true,
      correctionOf: null,
      supersededBy: null
    }
    if (this.batches.has(batch.id)) {
      // 重送同 id：保留首条，记录重送次数（来件日志本身也原样保留）
      batch.resendOf = batch.id
    }
    this.batches.set(batch.id, batch)
    if (batch.replaces) {
      const original = this.batches.get(batch.replaces)
      if (!original) throw new Error(`更正来件 ${batch.id} 指向不存在的区间 ${batch.replaces}`)
      original.supersededBy = batch.id
      batch.correctionOf = original.id
    }
    return batch
  }

  get(id) {
    return this.batches.get(id)
  }

  // 更正链：给定任一 id，返回同一条 replaces 链上的全部版本（每版都保留）
  chain(id) {
    const target = this.batches.get(id)
    if (!target) return []
    const rootId = (() => {
      let cur = target
      while (cur.replaces) cur = this.batches.get(cur.replaces)
      return cur.id
    })()
    const members = []
    for (const b of this.batches.values()) {
      let cur = b
      const seen = new Set()
      while (cur.replaces && !seen.has(cur.id)) {
        seen.add(cur.id)
        cur = this.batches.get(cur.replaces)
      }
      if (cur.id === rootId) members.push(b)
    }
    return members.sort((a, b) => a.receivedAt - b.receivedAt)
  }

  // 某时刻（按网关收件时间）已经到达的批次版本
  asOf(receivedAt) {
    return [...this.batches.values()].filter((b) => b.receivedAt <= receivedAt)
  }

  // 批次按某品级焓区间折算的可交付热量范围 MJ
  heatRangeMJ(batch, gradeId) {
    const enthalpy = this.site.grade(gradeId).netEnthalpyMJPerKg
    return mulR(batch.massKg, R(...enthalpy))
  }

  // 保守可认证热量 = 质量下界 × 净焓下界（无论不确定性如何都成立）
  provableHeatMJ(batch, gradeId) {
    const h = this.heatRangeMJ(batch, gradeId)
    return h[0]
  }

  // 批次到达指定支线的包络与给定观测/合同窗口的匹配证据
  matchWindow(batch, lineId, window) {
    const arrival = this.site.arrivalEnvelope(lineId, batch.source, batch.interval)
    const overlap = intersectR(arrival, window)
    if (!overlap) return null
    return {
      batchId: batch.id,
      source: batch.source,
      profile: batch.profile,
      receivedAt: batch.receivedAt,
      replaces: batch.replaces,
      supersededBy: batch.supersededBy,
      production: roundR(batch.interval),
      massKg: roundR(batch.massKg, 1),
      arrivalEnvelope: roundR(arrival),
      overlapWindow: roundR(overlap),
      overlapSeconds: overlap[1] - overlap[0],
      // 包络相交只说明“可能”由该批次供给；混合管中不能据此拆出单一来源
      certainty: 'possible'
    }
  }

  // 对一条支线的窗口，列出全部可能在窗内供汽的批次（含被更正版本，状态分别标注）
  candidatesForLineWindow(lineId, window, { asOfReceivedAt = Infinity } = {}) {
    const out = []
    for (const batch of this.batches.values()) {
      if (batch.receivedAt > asOfReceivedAt) continue
      if (!this.site.reachable(lineId, batch.source)) continue
      const m = this.matchWindow(batch, lineId, window)
      if (m) out.push(m)
    }
    return out.sort((a, b) => a.overlapWindow[0] - b.overlapWindow[0])
  }

  // 把一次表计区间的流量范围×时长折算为通过质量范围 kg
  static massFromFlowWindow(reading) {
    const seconds = reading.to - reading.from
    return [reading.kgS[0] * seconds, reading.kgS[1] * seconds]
  }

  // 表计窗口折算热量（用订单品级焓）
  heatFromReading(reading, gradeId) {
    const mass = BatchStore.massFromFlowWindow(reading)
    const enthalpy = R(...this.site.grade(gradeId).netEnthalpyMJPerKg)
    return mulR(mass, enthalpy)
  }
}

// 来源考证结论：把候选批次按低碳资格与可认证热量整理成认领证据
export function buildClaimEvidence(store, order, window, { asOfReceivedAt = Infinity, consumedBatchIds = new Set() } = {}) {
  const candidates = store.candidatesForLineWindow(order.line, window, { asOfReceivedAt })
  const enriched = candidates.map((c) => {
    const batch = store.get(c.batchId)
    const heat = store.heatRangeMJ(batch, order.grade)
    const carbon = store.site.carbonEligibility(batch.source)
    return {
      ...c,
      heatRangeMJ: roundR(heat),
      provableMJ: Math.round(heat[0] * 100) / 100,
      carbon,
      alreadyConsumed: consumedBatchIds.has(batch.id) || consumedBatchIds.has(batch.supersededBy ?? '')
    }
  })
  const clean = enriched.filter((c) => c.carbon.status === 'low-carbon' && !c.alreadyConsumed)
  return { orderId: order.id, line: order.line, grade: order.grade, window: roundR(window), candidates: enriched, cleanCandidates: clean }
}

export { addR }
