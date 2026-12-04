// 随仓场地资料模型：设备能力、管段拓扑/时滞、品级阈值、客户合同。
// 字段含义按 inputs/site.json 所在设备的单位读取（见 README）。

import { R, addR, thresholdStatus } from './range.mjs'

export class SiteModel {
  constructor(site) {
    this.site = site
    this.sources = site.sources
    this.pipes = site.pipes
    this.grades = site.grades
    this.district = site.district
    this.orders = new Map(Object.entries(site.district.records))
  }

  order(id) {
    const rec = this.orders.get(id)
    if (!rec) throw new Error(`未知客户订单：${id}`)
    return { id, ...rec, window: R(rec.from, rec.to) }
  }

  grade(id) {
    const g = this.grades[id]
    if (!g) throw new Error(`未知蒸汽品级：${id}`)
    return g
  }

  // 实际通过路径上的管段（有序）。D4/D5 经 parent=M；D6 由 F 直供。
  pathSegments(lineId, sourceId) {
    const line = this.pipes[lineId]
    if (!line) throw new Error(`未知管段/支线：${lineId}`)
    if (line.parent) {
      const main = this.pipes[line.parent]
      if (!main) throw new Error(`管段 ${lineId} 的父管段缺失：${line.parent}`)
      if (!main.from.includes(sourceId)) {
        throw new Error(`热源 ${sourceId} 不接入干管 ${line.parent}`)
      }
      return [
        { id: line.parent, ...main },
        { id: lineId, ...line }
      ]
    }
    if (!line.from.includes(sourceId)) {
      throw new Error(`热源 ${sourceId} 不接入支线 ${lineId}`)
    }
    return [{ id: lineId, ...line }]
  }

  // 热源是否经拓扑接入某支线（不抛错版本，供批量遍历）
  reachable(lineId, sourceId) {
    try {
      this.pathSegments(lineId, sourceId)
      return true
    } catch {
      return false
    }
  }

  // 路径总时滞范围 = 各段时滞范围之和（保留不确定性边界）
  pathLag(lineId, sourceId) {
    return addR(...this.pathSegments(lineId, sourceId).map((seg) => R(...seg.travelS)))
  }

  // 批次生产区间 [from,to] 经路径后到达支线计量点的证据包络
  arrivalEnvelope(lineId, sourceId, production) {
    const lag = this.pathLag(lineId, sourceId)
    return R(production[0] + lag[0], production[1] + lag[1])
  }

  // 合同/管段对支线的最低压力取品级与管段要求的较严者
  pressureFloor(order) {
    const grade = this.grade(order.grade)
    const pipe = this.pipes[order.line]
    return Math.max(grade.minPressureBar, pipe?.minPressureBar ?? 0)
  }

  // 表计读数对订单品级与合同的符合性；每项保留 ok/range/fail
  evaluateReading(order, reading) {
    const grade = this.grade(order.grade)
    const checks = []
    if (reading.kgS) {
      checks.push({
        metric: 'flow',
        label: '流量 kg/s',
        range: R(...reading.kgS),
        min: order.minKgS,
        status: thresholdStatus(R(...reading.kgS), order.minKgS)
      })
    }
    if (reading.pBar) {
      const floor = this.pressureFloor(order)
      checks.push({
        metric: 'pressure',
        label: '压力 bar',
        range: R(...reading.pBar),
        min: floor,
        status: thresholdStatus(R(...reading.pBar), floor)
      })
    }
    if (reading.tempC) {
      checks.push({
        metric: 'temp',
        label: '温度 °C',
        range: R(...reading.tempC),
        min: grade.minTempC,
        status: thresholdStatus(R(...reading.tempC), grade.minTempC)
      })
    }
    const rank = { ok: 2, range: 1, fail: 0 }
    const overall = checks.every((c) => c.status === 'ok')
      ? 'guaranteed'
      : checks.some((c) => c.status === 'fail')
        ? 'fail'
        : 'overlap'
    return { orderId: order.id, line: order.line, grade: order.grade, checks, compliance: overall }
  }

  // 热源低碳资格：因子区间整体低于园区阈值才算可认领低碳热源
  carbonEligibility(sourceId) {
    const s = this.sources[sourceId]
    if (!s) throw new Error(`未知热源：${sourceId}`)
    const factor = R(...s.factorKgPerMJ)
    const threshold = this.district.thresholdKgPerMJ
    let status
    if (factor[1] < threshold) status = 'low-carbon'
    else if (factor[0] >= threshold) status = 'fossil'
    else status = 'overlap'
    return { sourceId, factorKgPerMJ: factor, thresholdKgPerMJ: threshold, status }
  }

  // 路径物理容量上限（有给出 maxKgS 的管段/热源取最小）
  physicalCapacityKgS(lineId, sourceId) {
    const caps = [this.sources[sourceId]?.maxKgS, ...this.pathSegments(lineId, sourceId).map((s) => s.maxKgS)]
      .filter((v) => Number.isFinite(v))
    return caps.length ? Math.min(...caps) : null
  }

  // 支线对“合计供汽”的容量：经 parent 干管时取管段上限（混合合计受干管约束）；
  // 单一直供来源的支线把该热源上限计入（如 D6<-F=11）。
  lineCapacityKgS(lineId) {
    const line = this.pipes[lineId]
    if (!line) return null
    const caps = [line.maxKgS]
    if (line.parent) {
      caps.push(this.pipes[line.parent]?.maxKgS)
    } else {
      const sources = line.from ?? []
      if (sources.length === 1) caps.push(this.sources[sources[0]]?.maxKgS)
    }
    const finite = caps.filter((v) => Number.isFinite(v))
    return finite.length ? Math.min(...finite) : null
  }
}

export function createSiteModel(site) {
  return new SiteModel(site)
}
