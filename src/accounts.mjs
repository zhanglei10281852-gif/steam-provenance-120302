// 碳账户：客户凭据（consumption 为已使用凭据，不可撤销/不可转让）、
// 低碳份额核发（批次证据或备用热源保留量池）、校准更正后的账差与补配。

import { round2 } from './range.mjs'

export class LedgerError extends Error {}

export class CarbonLedger {
  constructor(site) {
    this.site = site
    /** 已使用凭据：来自 accounts/consumption 来件，不可变 */
    this.vouchers = new Map()
    /** 份额核发记录 */
    this.allocations = new Map()
    /** 账差调整记录 */
    this.adjustments = []
    /** 操作流水（受理/核发/调整/补配） */
    this.entries = []
    /** 备用洁净热源可认领保留量池（certifiableMJ 与实物管路上限分开使用） */
    this.reservePools = new Map()
    const bk = site.sources.BK
    if (bk?.certifiableMJ != null) {
      this.reservePools.set('BK-CERT', {
        id: 'BK-CERT',
        source: 'BK',
        totalMJ: bk.certifiableMJ,
        allocatedMJ: 0,
        allocationIds: []
      })
    }
    this.idCounters = new Map()
    this.logSeq = 0
  }

  _nextId(prefix) {
    const n = (this.idCounters.get(prefix) ?? 0) + 1
    this.idCounters.set(prefix, n)
    return `${prefix}-${String(n).padStart(3, '0')}`
  }

  _log(entry) {
    this.logSeq += 1
    this.entries.push({ seq: this.logSeq, ...entry })
  }

  ingestConsumption(event) {
    const p = event.payload
    const voucher = {
      id: p.voucher,
      order: p.order,
      claimMJ: p.claimMJ,
      at: p.at, // 账户操作时间（设备/账户观测时间）
      receivedAt: event.receivedAt, // 网关收件时间
      sourceBatch: p.source,
      status: 'consumed',
      immutable: true,
      settlement: null
    }
    this.vouchers.set(voucher.id, voucher)
    this._log({ kind: 'voucher-consumed', at: p.at, receivedAt: event.receivedAt, voucherId: voucher.id, order: voucher.order, mj: voucher.claimMJ, sourceBatch: voucher.sourceBatch })
    return voucher
  }

  // 计算某张凭据在更正前记录与更正后证据下的分别结算结论
  computeCorrectionSettlement(store, voucherId) {
    const voucher = this.vouchers.get(voucherId)
    if (!voucher) throw new LedgerError(`未知凭据：${voucherId}`)
    const order = this.site.order(voucher.order)
    const original = store.get(voucher.sourceBatch)
    if (!original) throw new LedgerError(`凭据 ${voucherId} 指向的批次不存在：${voucher.sourceBatch}`)
    const correction = original.supersededBy ? store.get(original.supersededBy) : null

    const preHeat = store.heatRangeMJ(original, order.grade)
    const preProvable = round2(preHeat[0])
    const preSupported = voucher.claimMJ <= preProvable + 1e-9

    let post = null
    if (correction) {
      const heat = store.heatRangeMJ(correction, order.grade)
      const provableLower = round2(heat[0])
      const provableCeiling = round2(heat[1])
      post = {
        batchId: correction.id,
        replaces: correction.replaces,
        massKg: [correction.massKg[0], correction.massKg[1]],
        profile: correction.profile,
        heatRangeMJ: [round2(heat[0]), round2(heat[1])],
        provableLowerMJ: provableLower, // 无论不确定性如何都可证明的较低份额
        provableCeilingMJ: provableCeiling,
        claimMJ: voucher.claimMJ,
        gapAtLowerMJ: round2(Math.max(0, voucher.claimMJ - provableLower)),
        uncoveredAtCeilingMJ: round2(Math.max(0, voucher.claimMJ - provableCeiling)),
        fullySupported: voucher.claimMJ <= provableCeiling + 1e-9
      }
    }
    return {
      voucherId: voucher.id,
      orderId: voucher.order,
      grade: order.grade,
      bookedAt: voucher.at,
      preCorrection: {
        batchId: original.id,
        profile: original.profile,
        massKg: [original.massKg[0], original.massKg[1]],
        heatRangeMJ: [round2(preHeat[0]), round2(preHeat[1])],
        provableLowerMJ: preProvable,
        claimMJ: voucher.claimMJ,
        supportedAtBooking: preSupported,
        settledAsConsumed: true
      },
      postCorrection: post,
      differenceMJ: post ? post.gapAtLowerMJ : 0
    }
  }

  // 按可证明较低份额办理账差（原厂确认；不影响实物供汽合同）
  applyAdjustment(store, { voucherId, at, approvedBy = 'duty-officer', note = '' }) {
    const settlement = this.computeCorrectionSettlement(store, voucherId)
    const voucher = this.vouchers.get(voucherId)
    if (!settlement.postCorrection) throw new LedgerError(`${voucherId} 没有更正区间，无需账差`)
    const diff = settlement.differenceMJ
    const adj = {
      id: this._nextId('ADJ'),
      kind: 'correction-difference',
      at,
      order: voucher.order,
      voucherId,
      fromMJ: voucher.claimMJ,
      provableLowerMJ: settlement.postCorrection.provableLowerMJ,
      deltaMJ: -diff,
      basisBatch: settlement.postCorrection.batchId,
      approvedBy,
      note: note || '按仪表校准更正后仍可证明的较低份额办理账差'
    }
    this.adjustments.push(adj)
    voucher.settlement = { mode: 'adjust', at, adjustmentId: adj.id, recognizedMJ: settlement.postCorrection.provableLowerMJ, differenceMJ: diff }
    this._log({ ...adj })
    return { settlement, adjustment: adj }
  }

  // 补配：须原厂认可且保留量池尚有余额；补配量默认等于账差
  applyMakeup(store, { voucherId, at, approvedBy, amountMJ = null, poolId = 'BK-CERT', note = '' }) {
    if (!approvedBy) throw new LedgerError('补配必须有原厂认可记录（approvedBy）')
    const settlement = this.computeCorrectionSettlement(store, voucherId)
    const voucher = this.vouchers.get(voucherId)
    if (!settlement.postCorrection) throw new LedgerError(`${voucherId} 没有更正区间，无需补配`)
    const need = amountMJ ?? settlement.differenceMJ
    if (!(need > 0)) throw new LedgerError('账差为 0，无需补配')
    const pool = this.reservePools.get(poolId)
    if (!pool) throw new LedgerError(`保留量池不存在：${poolId}`)
    const remaining = round2(pool.totalMJ - pool.allocatedMJ)
    if (need > remaining + 1e-9) {
      throw new LedgerError(`备用洁净热源保留量不足：申请补配 ${need} MJ，池内剩余 ${remaining} MJ`)
    }
    const alloc = this.allocateReserve({
      poolId, order: voucher.order, mj: need, at,
      reason: `凭据 ${voucherId} 校准更正账差补配`, approvedBy,
      relatedVoucher: voucherId, note
    })
    const adj = {
      id: this._nextId('ADJ'),
      kind: 'correction-reconciled-by-makeup',
      at,
      order: voucher.order,
      voucherId,
      fromMJ: voucher.claimMJ,
      provableLowerMJ: settlement.postCorrection.provableLowerMJ,
      deltaMJ: -settlement.differenceMJ,
      makeupAllocationId: alloc.id,
      basisBatch: settlement.postCorrection.batchId,
      approvedBy,
      note: note || '更正后较低份额 + 原厂认可的保留量补配，账差结清'
    }
    this.adjustments.push(adj)
    voucher.settlement = {
      mode: 'makeup', at, adjustmentId: adj.id, makeupAllocationId: alloc.id,
      correctedFloorMJ: settlement.postCorrection.provableLowerMJ,
      makeupMJ: alloc.mj, differenceMJ: settlement.differenceMJ
    }
    this._log({ ...adj })
    return { settlement, adjustment: adj, allocation: alloc }
  }

  // 对具体批次按证据核发低碳份额（批次保守可认证量内）
  allocateBatch(store, { batchId, order, mj, at, approvedBy = null, evidence = null }) {
    const batch = store.get(batchId)
    if (!batch) throw new LedgerError(`批次不存在：${batchId}`)
    const orderRec = this.site.order(order)
    const heat = store.heatRangeMJ(batch, orderRec.grade)
    const provable = round2(heat[0])
    const already = this.batchAllocatedMJ(batchId)
    if (mj > provable - already + 1e-9) {
      throw new LedgerError(`批次 ${batchId} 保守可证明热量 ${provable} MJ，已核发 ${round2(already)} MJ，无法再核发 ${mj} MJ`)
    }
    const carbon = this.site.carbonEligibility(batch.source)
    if (carbon.status !== 'low-carbon') throw new LedgerError(`热源 ${batch.source} 因子 ${carbon.factorKgPerMJ[1]} 不低于阈值 ${carbon.thresholdKgPerMJ}，不能认领低碳份额`)
    const alloc = {
      id: this._nextId('ALLOC'),
      kind: 'batch-claim',
      at, order, mj: round2(mj),
      sourceKind: 'batch', batchId, source: batch.source,
      grade: orderRec.grade,
      evidenceHeatRangeMJ: [round2(heat[0]), round2(heat[1])],
      provableMJ: provable,
      approvedBy, evidence,
      status: 'issued'
    }
    this.allocations.set(alloc.id, alloc)
    this._log({ kind: 'claim-allocated', at, allocationId: alloc.id, order, mj: alloc.mj, batchId })
    return alloc
  }

  allocateReserve({ poolId, order, mj, at, reason = '', approvedBy = null, relatedVoucher = null, note = '' }) {
    const pool = this.reservePools.get(poolId)
    if (!pool) throw new LedgerError(`保留量池不存在：${poolId}`)
    const remaining = round2(pool.totalMJ - pool.allocatedMJ)
    if (mj > remaining + 1e-9) throw new LedgerError(`保留量池 ${poolId} 余额 ${remaining} MJ 不足 ${mj} MJ`)
    const alloc = {
      id: this._nextId('ALLOC'),
      kind: 'reserve-claim',
      at, order, mj: round2(mj),
      sourceKind: 'reserve', poolId, source: pool.source,
      reason, approvedBy, relatedVoucher, note,
      status: 'issued'
    }
    this.allocations.set(alloc.id, alloc)
    pool.allocatedMJ = round2(pool.allocatedMJ + mj)
    pool.allocationIds.push(alloc.id)
    this._log({ kind: 'reserve-allocated', at, allocationId: alloc.id, order, mj: alloc.mj, poolId })
    return alloc
  }

  batchAllocatedMJ(batchId) {
    return [...this.allocations.values()]
      .filter((a) => a.sourceKind === 'batch' && a.batchId === batchId && a.status === 'issued')
      .reduce((s, a) => s + a.mj, 0)
  }

  reserveRemainingMJ(poolId = 'BK-CERT') {
    const p = this.reservePools.get(poolId)
    return p ? round2(p.totalMJ - p.allocatedMJ) : 0
  }

  // 订单当前可认领/已入账低碳份额净额（凭据 + 核发 + 账差）
  orderBalance(orderId) {
    const voucherMJ = [...this.vouchers.values()].filter((v) => v.order === orderId).reduce((s, v) => s + v.claimMJ, 0)
    const allocMJ = [...this.allocations.values()].filter((a) => a.order === orderId).reduce((s, a) => s + a.mj, 0)
    const adjMJ = this.adjustments.filter((a) => a.order === orderId).reduce((s, a) => s + a.deltaMJ, 0)
    return { orderId, voucherConsumedMJ: round2(voucherMJ), allocationMJ: round2(allocMJ), adjustmentMJ: round2(adjMJ), recognizedMJ: round2(voucherMJ + allocMJ + adjMJ) }
  }

  // 已被凭据占用的批次（含其更正链），不得转给其他客户
  consumedBatchIds(store) {
    const ids = new Set()
    for (const v of this.vouchers.values()) {
      for (const b of store.chain(v.sourceBatch)) ids.add(b.id)
    }
    return ids
  }

  snapshot() {
    const orderIds = new Set([
      ...[...this.vouchers.values()].map((v) => v.order),
      ...[...this.allocations.values()].map((a) => a.order)
    ])
    return {
      vouchers: [...this.vouchers.values()],
      allocations: [...this.allocations.values()],
      adjustments: this.adjustments,
      entries: this.entries,
      reservePools: Object.fromEntries([...this.reservePools.entries()].map(([id, p]) => [id, { ...p, remainingMJ: round2(p.totalMJ - p.allocatedMJ) }])),
      balances: [...orderIds].map((o) => this.orderBalance(o))
    }
  }
}
