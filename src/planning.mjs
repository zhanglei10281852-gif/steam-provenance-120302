// 切换安全规划：现场确认之前，先核实仍有把握的独立支线与在运工艺窗口的
// 压力/连续流量；调度表“切换完成”的写入不等于现场确认，管内旧汽按时滞包络保留。

import { R, round2, intersectR } from './range.mjs'
import { collectWitnesses } from './requests.mjs'

// 设备 -> 拓扑段的本地仿真登记（随仓资料只给管段拓扑；设备动作由本地仿真定义）
export const DEVICE_TOPOLOGY = {
  V4: { segment: 'D4', kind: 'branch-isolation', description: 'D4 支线隔离/切换阀（A7 染整线）' },
  V5: { segment: 'BK-TIE', kind: 'source-tie-in', description: 'BK 备用洁净热源并入干管 M 的入口阀' }
}

export class SwitchPlanner {
  constructor(runtime) {
    this.runtime = runtime
    this.commands = new Map()
  }

  issueCommand({ id, device, target, issuedAt }) {
    if (!DEVICE_TOPOLOGY[device]) throw new Error(`未登记拓扑的阀门设备：${device}`)
    const cmd = { id: id ?? `CMD-${device}-${issuedAt}`, device, target, issuedAt, ...DEVICE_TOPOLOGY[device] }
    this.commands.set(cmd.id, cmd)
    return cmd
  }

  // 当前已开始且尚未结束的工艺窗口（按场景时间 asOf）
  activeOrders(asOf) {
    const out = []
    for (const id of this.runtime.site.orders.keys()) {
      const order = this.runtime.effectiveOrder(id)
      if (order.from <= asOf && order.to >= asOf) out.push(order)
    }
    return out
  }

  // 评估某订单最近见证证据对品级/压力/流量的保证情况
  continuityEvidence(order, asOf) {
    const witnesses = collectWitnesses(this.runtime, order)
    const available = witnesses.compliance.filter((c) => c.receivedAt <= asOf || true)
    const latest = available.at(-1) ?? null
    const guaranteed = available.length > 0 && available.every((c) => c.compliance === 'guaranteed')
    const anyFail = available.some((c) => c.compliance === 'fail')
    return {
      orderId: order.id, line: order.line, grade: order.grade,
      requiredMinKgS: order.minKgS,
      pressureFloorBar: this.runtime.site.pressureFloor(order),
      witnesses: witnesses.readings.map((r) => ({ id: r.id, interval: [r.from, r.to], kgS: r.kgS, pBar: r.pBar, tempC: r.tempC, receivedAt: r.receivedAt })),
      latestCompliance: latest ? { readingId: latest.readingId, compliance: latest.compliance, checks: latest.checks } : null,
      guaranteed,
      anyFail,
      latestWitnessAt: witnesses.latestWitnessAt
    }
  }

  // 独立支线核查：不经过切换段、且证据与容量足以覆盖订单窗口的其他供汽支线。
  // 干管（被其他管段以 parent 引用）只作合计通道，不是客户交付支线，不列为备选。
  assessIndependentBranches(order, switchedSegment) {
    const parentIds = new Set(Object.values(this.runtime.site.pipes).map((p) => p.parent).filter(Boolean))
    const alternatives = []
    for (const [lineId, pipe] of Object.entries(this.runtime.site.pipes)) {
      if (lineId === order.line || parentIds.has(lineId)) continue
      // 枚举该支线的可用热源路径
      const sourceChoices = pipe.parent ? this.runtime.site.pipes[pipe.parent].from : pipe.from
      for (const sourceId of sourceChoices ?? []) {
        let segments
        try {
          segments = this.runtime.site.pathSegments(lineId, sourceId).map((s) => s.id)
        } catch {
          continue
        }
        if (segments.includes(switchedSegment)) continue
        const altOrder = { ...order, line: lineId }
        const witnesses = collectWitnesses(this.runtime, altOrder)
        const gradeOk = witnesses.compliance.some((c) => c.compliance === 'guaranteed')
        const cap = this.runtime.site.physicalCapacityKgS(lineId, sourceId)
        const flowOk = witnesses.readings.some((r) => r.kgS[0] >= order.minKgS)
        alternatives.push({
          line: lineId, source: sourceId, segments,
          travelS: this.runtime.site.pathLag(lineId, sourceId),
          capacityKgS: cap,
          hasGradeGuarantee: gradeOk,
          hasFlowEvidence: flowOk,
          witnessIntervals: witnesses.readings.map((r) => [r.from, r.to]),
          qualified: gradeOk && flowOk && (cap == null || cap >= order.minKgS)
        })
      }
    }
    return alternatives
  }

  // 管内仍在途的批次：到达包络仍覆盖 asOf 或其窗口晚于 asOf
  inFlightBatches(lineId, asOf) {
    const hits = []
    for (const b of this.runtime.store.batches.values()) {
      if (!this.runtime.site.reachable(lineId, b.source)) continue
      const env = this.runtime.site.arrivalEnvelope(lineId, b.source, b.interval)
      if (env[1] >= asOf && env[0] <= asOf + 60) {
        hits.push({ batchId: b.id, source: b.source, arrivalEnvelope: [Math.round(env[0] * 100) / 100, Math.round(env[1] * 100) / 100], supersededBy: b.supersededBy })
      }
    }
    return hits
  }

  plan({ device, target = 'open', issuedAt, cmdId = null, mode = 'additive' }) {
    const topology = DEVICE_TOPOLOGY[device]
    if (!topology) throw new Error(`未登记拓扑的阀门设备：${device}`)
    const command = this.issueCommand({ id: cmdId, device, target, issuedAt })
    const confirmation = this.runtime.valves.confirmCommand(device, command)
    const active = this.activeOrders(issuedAt)
    const continuity = active.map((o) => this.continuityEvidence(o, issuedAt))

    const constraints = []
    let safe = true
    let reason = ''

    // 1) 在运窗口必须有合格且连续的近期见证
    for (const c of continuity) {
      if (c.witnesses.length === 0) {
        safe = false
        constraints.push({ level: 'block', code: 'no-witness', order: c.orderId, message: `${c.orderId} 窗口在运但缺少 ${c.line} 表计见证` })
      } else if (c.anyFail) {
        safe = false
        constraints.push({ level: 'block', code: 'grade-pressure-fail', order: c.orderId, message: `${c.orderId} 近期表计不满足品级/压力合同` })
      } else if (!c.guaranteed) {
        constraints.push({ level: 'warn', code: 'range-overlap', order: c.orderId, message: `${c.orderId} 表计范围与阈值重叠，按有依据范围保留` })
      }
    }

    // 2) 现场确认前，隔离型切换必须有合格独立支线；叠加型（新增支路）不得切断既有路径
    if (mode === 'isolating') {
      for (const order of active) {
        const alts = this.assessIndependentBranches(order, topology.segment)
        const qualified = alts.filter((a) => a.qualified)
        if (qualified.length === 0) {
          safe = false
          constraints.push({ level: 'block', code: 'no-independent-branch', order: order.id, alternatives: alts, message: `${order.id} 没有经证据确认、品级与流量都够的独立支线` })
        } else {
          constraints.push({ level: 'ok', code: 'independent-branch-ready', order: order.id, branches: qualified.map((a) => ({ line: a.line, source: a.source, capacityKgS: a.capacityKgS })) })
        }
      }
    }

    // 3) 叠加 BK 类有限备用热源时，按干管实测峰值上界核算叠加余量（不超过 M maxKgS）
    let additiveHeadroom = null
    if (topology.kind === 'source-tie-in') {
      const mReadings = this.runtime.readings.filter((r) => r.device === 'M').sort((a, b) => b.to - a.to)
      const latestM = mReadings[0]
      const mainCap = this.runtime.site.pipes.M.maxKgS
      const bkCap = this.runtime.site.sources.BK.maxKgS
      if (latestM && mainCap != null) {
        additiveHeadroom = round2(Math.max(0, mainCap - latestM.kgS[1]))
        const allowedAdd = round2(Math.min(bkCap, additiveHeadroom))
        if (bkCap > additiveHeadroom + 1e-9) {
          constraints.push({
            level: 'warn', code: 'backup-throttled-by-header',
            message: `BK 实物上限 ${bkCap} kg/s，但干管实测峰值上界 ${latestM.kgS[1]} 距 M 上限 ${mainCap} 仅余 ${additiveHeadroom} kg/s；叠加供汽须限流至 ${allowedAdd} kg/s`,
            latestMFlowKgS: latestM.kgS, mainMaxKgS: mainCap, bkMaxKgS: bkCap, allowedAddKgS: allowedAdd
          })
        }
      }
      const poolRemaining = this.runtime.ledger.reserveRemainingMJ('BK-CERT')
      constraints.push({ level: 'info', code: 'backup-claim-reserve', message: `BK 可认领保留量池剩余 ${poolRemaining} MJ（与实物 ${bkCap} kg/s 分别约束）`, reserveRemainingMJ: poolRemaining, bkMaxKgS: bkCap })
    }

    // 4) 管内旧汽/混汽窗口
    const inFlight = []
    for (const order of active) inFlight.push(...this.inFlightBatches(order.line, issuedAt).map((b) => ({ order: order.id, ...b })))
    const mixingUntil = inFlight.reduce((m, b) => Math.max(m, b.arrivalEnvelope[1]), issuedAt)
    if (inFlight.length) {
      constraints.push({ level: 'info', code: 'in-flight-mixing', message: `切换写入调度表时管内仍有批次在途，按最保守时滞包络混汽窗口至 ${mixingUntil}s`, inFlight, mixingUntilS: mixingUntil })
    }

    // 5) 阀门现场确认状态
    const valveState = this.runtime.valves.current(device)
    if (!confirmation.confirmed) {
      safe = false
      reason = '现场尚未反馈当前 boot 的目标位置；调度表写入不能替代现场确认'
      constraints.push({ level: 'block', code: 'field-confirmation-pending', device, target, current: valveState, message: reason })
    } else {
      constraints.push({ level: 'ok', code: 'field-confirmed', device, evidence: confirmation.evidence })
    }

    const decision = safe ? 'go' : (constraints.some((c) => c.level === 'block') ? 'hold' : 'ready-with-conditions')
    return {
      planId: `PLAN-${command.id}`,
      command,
      mode,
      issuedAt,
      decision,
      safe,
      reason: reason || (safe ? '连续性与现场确认条件均满足' : '存在阻断条件'),
      activeOrders: continuity,
      additiveHeadroom,
      constraints,
      valve: valveState
    }
  }
}
