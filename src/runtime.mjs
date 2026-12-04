// 联调运行时：把随仓来件、模拟设备帧、客户请求与碳账户操作接到同一时间轴。
// 纯本地、零依赖；HTTP/CLI/仿真脚本都通过本类操作。

import { loadInputs } from '../inspect-inputs.mjs'
import { R, round2 } from './range.mjs'
import { SiteModel } from './site.mjs'
import { BatchStore, buildClaimEvidence } from './provenance.mjs'
import { ValveRegistry } from './valves.mjs'
import { CarbonLedger } from './accounts.mjs'
import { RequestStore, collectWitnesses, witnessedHeat, committedFlowOnLine } from './requests.mjs'
import { SwitchPlanner } from './planning.mjs'

export class SteamRuntime {
  constructor({ site, events = [], now = 0 } = {}) {
    if (!site) throw new Error('SteamRuntime 需要 site 资料')
    this.site = new SiteModel(site)
    this.store = new BatchStore(this.site)
    this.valves = new ValveRegistry()
    this.ledger = new CarbonLedger(this.site)
    this.requests = new RequestStore()
    this.planner = new SwitchPlanner(this)
    this.rawEvents = []
    this.readings = []
    this.adoptions = []
    this.overrides = new Map() // 改约生效后的合同覆盖（不改写 inputs 文件）
    this.warnings = []
    this.now = now
    for (const event of events) this.ingest(event)
  }

  static async fromDirectory(directory) {
    const { site, events } = await loadInputs(directory)
    return new SteamRuntime({ site, events })
  }

  // 接入一条设备来件；原始事件全部保留（补报、重送、迟到帧不丢弃）
  ingest(event) {
    if (!event || typeof event !== 'object') throw new Error('设备来件必须是对象')
    this.rawEvents.push(event)
    if (Number.isSafeInteger(event.receivedAt)) this.now = Math.max(this.now, event.receivedAt)
    switch (event.type) {
      case 'delivery':
        this.store.ingestDelivery(event)
        break
      case 'flow':
        this.readings.push({
          id: event.payload.id,
          device: event.device,
          receivedAt: event.receivedAt,
          ...event.payload
        })
        break
      case 'adoption':
        this.adoptions.push({
          order: event.payload.order,
          state: event.payload.state,
          at: event.payload.at,
          receivedAt: event.receivedAt,
          device: event.device
        })
        break
      case 'position':
        this.valves.ingest(event)
        break
      case 'consumption':
        this.ledger.ingestConsumption(event)
        break
      default:
        this.warnings.push(`未接入的来件类型：${String(event.type)}（已原样保留）`)
    }
    return event
  }

  setNow(t) {
    this.now = t
    return this.now
  }

  // 改约后的有效合同
  effectiveOrder(id) {
    const base = this.site.order(id)
    const ov = this.overrides.get(id)
    if (!ov) return base
    const from = ov.from ?? base.from
    const to = ov.to ?? base.to
    return { ...base, ...ov, from, to, window: R(from, to) }
  }

  // ---------- 请求受理与核发 ----------

  submitRequest(input, at = this.now) {
    const req = this.requests.create(input, at)
    this.adjudicate(req)
    return req
  }

  reevaluate(reqId, at = this.now) {
    const req = this.requests.get(reqId)
    if (!req) throw new Error(`未知请求：${reqId}`)
    req.history.push({ at, action: 're-evaluate', note: '新证据到达后重新核发' })
    this.adjudicate(req)
    return req
  }

  adjudicate(req) {
    if (req.kind === 'supply') return this._adjudicateSupply(req)
    if (req.kind === 'claim') return this._adjudicateClaim(req)
    if (req.kind === 'change') return this._adjudicateChange(req)
    throw new Error(`未知请求类型：${req.kind}`)
  }

  _witnessBundle(order) {
    const witnesses = collectWitnesses(this, order)
    const heat = witnessedHeat(this, order, witnesses)
    return { witnesses, heat }
  }

  _adjudicateSupply(req) {
    const d = req.detail ?? {}
    const orderId = req.order
    const base = this.site.order(orderId)
    const proposed = {
      ...base,
      from: d.from ?? base.from,
      to: d.to ?? base.to,
      minKgS: d.minKgS ?? base.minKgS,
      grade: d.grade ?? base.grade
    }
    proposed.window = R(proposed.from, proposed.to)

    const { witnesses } = this._witnessBundle(proposed)
    const committed = committedFlowOnLine(this, proposed.line, proposed.window, orderId)
    const capacityKgS = this.site.lineCapacityKgS(proposed.line)
    const observedPeak = witnesses.readings.length
      ? R(Math.min(...witnesses.readings.map((r) => r.kgS[0])), Math.max(...witnesses.readings.map((r) => r.kgS[1])))
      : null

    const gradeResults = witnesses.compliance
    const hasFail = gradeResults.some((c) => c.compliance === 'fail')
    const allGuaranteed = gradeResults.length > 0 && gradeResults.every((c) => c.compliance === 'guaranteed')
    const overlap = gradeResults.some((c) => c.compliance === 'overlap')

    const need = proposed.minKgS
    const usedPlusCommitted = round2(committed.totalMinKgS + need)
    const capacityOk = capacityKgS == null || usedPlusCommitted <= capacityKgS + 1e-9

    let decision
    const reasons = []
    if (hasFail) {
      decision = 'rejected'
      reasons.push('近期表计存在不满足品级/压力/流量合同的区间')
    } else if (!capacityOk) {
      decision = 'rejected'
      reasons.push(`容量不足：新申请 ${need} kg/s + 已承诺 ${committed.totalMinKgS} kg/s > 管段上限 ${capacityKgS} kg/s`)
    } else if (overlap) {
      decision = 'approved-with-conditions'
      reasons.push('测量范围与阈值重叠，按保留范围运行并要求仪表复核')
    } else {
      decision = 'approved'
      reasons.push(allGuaranteed ? '已有表计证据证明品级与连续流量合格，容量核算通过' : '容量核算通过（暂无同窗口表计见证，到厂后以表计为准）')
    }

    req.adjudication = {
      decision,
      acceptedAt: req.acceptedAt,
      witnessedAt: witnesses.latestWitnessAt,
      firstWitnessAt: witnesses.firstWitnessAt,
      order: { id: orderId, line: proposed.line, grade: proposed.grade, window: [proposed.from, proposed.to], minKgS: proposed.minKgS },
      capacity: {
        observedPeakKgS: observedPeak ? [round2(observedPeak[0]), round2(observedPeak[1])] : null,
        committedKgS: committed.totalMinKgS,
        commitments: committed.commitments,
        requestedKgS: need,
        usedPlusCommittedKgS: usedPlusCommitted,
        lineMaxKgS: capacityKgS,
        headroomKgS: capacityKgS == null ? null : round2(capacityKgS - usedPlusCommitted)
      },
      gradeCompliance: gradeResults.map((c) => ({ readingId: c.readingId, interval: [c.interval[0], c.interval[1]], compliance: c.compliance })),
      reasons
    }
    req.status = decision === 'approved' ? 'approved' : decision === 'rejected' ? 'rejected' : 'approved-with-conditions'
    req.history.push({ at: this.now, action: 'adjudicated', note: decision })
    return req
  }

  _adjudicateClaim(req) {
    const d = req.detail ?? {}
    const order = this.effectiveOrder(req.order)
    const mj = Number(d.claimMJ ?? order.claimMJ)
    if (!Number.isFinite(mj) || mj <= 0) throw new Error('认领量 claimMJ 必须为正数')

    const { witnesses, heat } = this._witnessBundle(order)
    const witnessedAt = witnesses.latestWitnessAt
    const consumed = this.ledger.consumedBatchIds(this.store)

    // 以真实送达区间（表计窗口并集）为考证窗口；无表计时退回合同窗口
    const witnessSpan = witnesses.readings.length
      ? R(Math.min(...witnesses.readings.map((r) => r.from)), Math.max(...witnesses.readings.map((r) => r.to)))
      : order.window
    const evidence = buildClaimEvidence(this.store, order, witnessSpan, { consumedBatchIds: consumed })

    const availableBatches = evidence.cleanCandidates
      .map((c) => ({ ...c, allocatedMJ: this.ledger.batchAllocatedMJ(c.batchId), headroomMJ: round2(c.provableMJ - this.ledger.batchAllocatedMJ(c.batchId)) }))
      .filter((c) => c.headroomMJ >= mj - 1e-9)
      .sort((a, b) => b.headroomMJ - a.headroomMJ)

    const base = {
      decision: null,
      acceptedAt: req.acceptedAt,
      witnessedAt,
      firstWitnessAt: witnesses.firstWitnessAt,
      requestedMJ: mj,
      orderId: order.id,
      line: order.line,
      grade: order.grade,
      delivery: heat,
      witnessIntervals: witnesses.readings.map((r) => ({ id: r.id, interval: [r.from, r.to], kgS: r.kgS, pBar: r.pBar, tempC: r.tempC })),
      candidateBatches: evidence.candidates,
      cleanCandidates: evidence.cleanCandidates,
      consumedBatchIds: [...consumed],
      reserve: {
        poolId: 'BK-CERT',
        totalMJ: this.site.sources.BK.certifiableMJ,
        remainingMJ: this.ledger.reserveRemainingMJ('BK-CERT'),
        bkMaxKgS: this.site.sources.BK.maxKgS
      },
      reasons: []
    }

    if (availableBatches.length > 0) {
      const chosen = availableBatches[0]
      const alloc = this.ledger.allocateBatch(this.store, {
        batchId: chosen.batchId, order: order.id, mj, at: this.now,
        evidence: { witnessSpan: [witnessSpan[0], witnessSpan[1]], heatRangeMJ: chosen.heatRangeMJ }
      })
      base.decision = 'approved'
      base.allocationId = alloc.id
      base.allocatedAgainst = { kind: 'batch', batchId: chosen.batchId, source: chosen.source, provableMJ: chosen.provableMJ, heatRangeMJ: chosen.heatRangeMJ }
      base.reasons.push(`真实送达区间 ${witnessSpan[0]}-${witnessSpan[1]} 有 ${chosen.source} 批次 ${chosen.batchId} 的路径证据，保守可认证 ${chosen.provableMJ} MJ ≥ 申请 ${mj} MJ`)
      base.reasons.push('已用凭据（如 V-A/r7 更正链）已排除，不向其他客户转移')
      req.status = 'approved'
    } else {
      // 没有可证明的未占用批次时，不自动动用备用保留量；给出有限范围评估，
      // 由值班员在原厂/现场约束下显式核发（issueClaimFromReserve）。
      const reserve = base.reserve
      const totalClean = round2(evidence.cleanCandidates.reduce((s, c) => s + c.provableMJ, 0))
      base.reserveAssessment = {
        poolId: reserve.poolId,
        totalMJ: reserve.totalMJ,
        remainingMJ: reserve.remainingMJ,
        requestedMJ: mj,
        coversRequested: reserve.remainingMJ >= mj - 1e-9,
        bkMaxKgS: reserve.bkMaxKgS,
        soleSourceFeasible: order.minKgS <= reserve.bkMaxKgS,
        note: order.minKgS > reserve.bkMaxKgS
          ? `BK 实物上限 ${reserve.bkMaxKgS} kg/s < 合同最小流量 ${order.minKgS} kg/s：保留量可认领份额，但不能单独维持工艺流量，只能限量叠加`
          : 'BK 实物与保留量均在范围内'
      }
      base.availableCleanProvableMJ = totalClean
      base.decision = 'pending-evidence'
      base.reasons.push(witnesses.readings.length
        ? `表计证明送达热量 ${heat.heatMJ[0]}~${heat.heatMJ[1]} MJ，但当前收件中没有可在该区间到达 ${order.line} 的未占用低碳批次；申请已受理，等待热源补报/更正后核发，或由值班员在 BK 有限范围内显式调用备用保留量`
        : '该订单窗口暂无到厂表计见证，不能按实际已用容量核发')
      req.status = 'pending-evidence'
    }

    req.adjudication = base
    req.history.push({ at: this.now, action: 'adjudicated', note: base.decision })
    return req
  }

  // 值班员显式从 BK 备用洁净热源保留量池核发认领（有限范围、留痕）
  issueClaimFromReserve(reqId, { at = this.now, approvedBy = 'duty-officer' } = {}) {
    const req = this.requests.get(reqId)
    if (!req || req.kind !== 'claim') throw new Error(`未知认领请求：${reqId}`)
    const order = this.effectiveOrder(req.order)
    const mj = Number(req.detail.claimMJ ?? order.claimMJ)
    const alloc = this.ledger.allocateReserve({
      poolId: 'BK-CERT', order: order.id, mj, at,
      reason: `值班员显式核发 ${req.id}`, approvedBy
    })
    req.status = 'approved'
    req.adjudication = {
      ...(req.adjudication ?? {}),
      decision: 'approved-reserve',
      allocationId: alloc.id,
      allocatedAgainst: { kind: 'reserve', poolId: 'BK-CERT', source: 'BK' },
      issuedBy: approvedBy,
      issuedAt: at
    }
    req.history.push({ at, action: 'issued-reserve-claim', note: `${alloc.id} ${mj} MJ from BK-CERT by ${approvedBy}` })
    return req
  }

  _adjudicateChange(req) {
    const d = req.detail ?? {}
    const orderId = req.order
    const base = this.effectiveOrder(orderId)
    const proposed = {
      ...base,
      from: d.from ?? base.from,
      to: d.to ?? base.to,
      minKgS: d.minKgS ?? base.minKgS,
      grade: d.grade ?? base.grade
    }
    if (proposed.to <= proposed.from) throw new Error('改约窗口结束时间必须晚于开始时间')
    if (!this.site.grades[proposed.grade]) throw new Error(`未知品级：${proposed.grade}`)
    proposed.window = R(proposed.from, proposed.to)

    const { witnesses } = this._witnessBundle(proposed)
    const committed = committedFlowOnLine(this, proposed.line, proposed.window, orderId)
    const capacityKgS = this.site.lineCapacityKgS(proposed.line)
    const capacityOk = capacityKgS == null || committed.totalMinKgS + proposed.minKgS <= capacityKgS + 1e-9
    const fail = witnesses.compliance.some((c) => c.compliance === 'fail')
    const extension = proposed.to > base.to || proposed.from < base.from

    let decision
    const reasons = []
    if (fail) {
      decision = 'rejected'
      reasons.push('现有表计证据不满足改约后品级/压力要求')
    } else if (!capacityOk) {
      decision = 'rejected'
      reasons.push('改约后容量核算不通过')
    } else {
      decision = 'approved'
      reasons.push('改约后窗口与容量核算通过；输入资料不被改写，覆盖仅在运行时生效')
      if (extension) reasons.push('延长时段尚待表计到厂见证，仿真/补报到达后可在状态中核对')
      this.overrides.set(orderId, {
        from: proposed.from, to: proposed.to, minKgS: proposed.minKgS, grade: proposed.grade
      })
    }

    req.adjudication = {
      decision,
      acceptedAt: req.acceptedAt,
      witnessedAt: witnesses.latestWitnessAt,
      change: { from: base.from, to: base.to, minKgS: base.minKgS, grade: base.grade },
      proposed: { from: proposed.from, to: proposed.to, minKgS: proposed.minKgS, grade: proposed.grade },
      capacity: { committedKgS: committed.totalMinKgS, requestedMinKgS: proposed.minKgS, lineMaxKgS: capacityKgS },
      witnessIntervals: witnesses.readings.map((r) => [r.from, r.to]),
      reasons,
      applied: decision === 'approved'
    }
    req.status = decision === 'approved' ? 'changed' : 'rejected'
    req.history.push({ at: this.now, action: 'adjudicated', note: decision })
    return req
  }

  // ---------- 碳账操作 ----------

  settleVoucher(args) {
    if (args.choice === 'adjust') return this.ledger.applyAdjustment(this.store, args)
    if (args.choice === 'makeup') return this.ledger.applyMakeup(this.store, args)
    throw new Error("settleVoucher choice 必须是 'adjust' 或 'makeup'")
  }

  planSwitch(args) {
    return this.planner.plan(args)
  }

  // ---------- 快照 ----------

  snapshot() {
    const a7 = this.ledger.vouchers.has('V-A')
      ? this.ledger.computeCorrectionSettlement(this.store, 'V-A')
      : null
    return {
      now: this.now,
      site: {
        week: this.site.district.week,
        thresholdKgPerMJ: this.site.district.thresholdKgPerMJ,
        sources: this.site.sources,
        pipes: this.site.pipes,
        grades: this.site.grades
      },
      counts: {
        events: this.rawEvents.length,
        readings: this.readings.length,
        adoptions: this.adoptions.length,
        batches: this.store.batches.size,
        requests: this.requests.requests.size
      },
      rawEvents: this.rawEvents,
      readings: this.readings,
      adoptions: this.adoptions,
      batches: [...this.store.batches.values()].map((b) => ({
        id: b.id, source: b.source, device: b.device, receivedAt: b.receivedAt,
        from: b.from, to: b.to, massKg: b.massKg, profile: b.profile,
        replaces: b.replaces, supersededBy: b.supersededBy, synthetic: b.synthetic
      })),
      valves: this.valves.snapshot(),
      ledger: this.ledger.snapshot(),
      requests: this.requests.list(),
      effectiveOrders: [...this.site.orders.keys()].map((id) => this.effectiveOrder(id)),
      overrides: Object.fromEntries(this.overrides),
      settlementA7: a7,
      warnings: this.warnings
    }
  }
}
