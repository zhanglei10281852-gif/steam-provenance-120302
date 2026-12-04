// 本地联调剧情：原样回放 inputs/telemetry.json 的 13 条来件，
// 再按同一时间轴合成后续设备动作与客户/值班员操作，覆盖任务书全部关键情节。
// 纯确定性、无定时器；CLI `npm run demo` 与 test/scenario.test.mjs 共用。

import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { SteamRuntime } from './runtime.mjs'
import { R, round2 } from './range.mjs'
import { collectWitnesses, witnessedHeat } from './requests.mjs'

const defaultDirectory = fileURLToPath(new URL('../inputs/', import.meta.url))

// 合成的后续设备来件（形状与 inputs/telemetry.json 一致；synthetic 仅作标注）
export const CONTINUATION_EVENTS = [
  {
    receivedAt: 206, device: 'R', type: 'delivery', synthetic: true,
    payload: { id: 'r8', from: 170, to: 186, massKg: [42, 48], profile: 'p2' }
  },
  {
    receivedAt: 208, device: 'BK', type: 'delivery', synthetic: true,
    payload: { id: 'b0', from: 118, to: 150, massKg: [20, 26], profile: 'bk1' }
  },
  {
    receivedAt: 212, device: 'D5', type: 'flow', synthetic: true,
    payload: { id: 'd52', from: 212, to: 218, kgS: [5.5, 6.5], pBar: [5.3, 5.7], tempC: [153, 157] }
  },
  {
    receivedAt: 214, device: 'M', type: 'flow', synthetic: true,
    payload: { id: 'm9', from: 213, to: 219, kgS: [9.5, 10.5], pBar: [5.3, 5.7], tempC: [152, 155] }
  },
  {
    receivedAt: 225, device: 'V5', type: 'position', synthetic: true,
    payload: { cmd: 'k1', state: 'moving', at: 224, boot: 'v1' }
  },
  {
    receivedAt: 228, device: 'D6', type: 'flow', synthetic: true,
    payload: { id: 'd62', from: 223, to: 229, kgS: [2.5, 3.5], pBar: [4.9, 5.2], tempC: [144, 149] }
  },
  {
    receivedAt: 233, device: 'V5', type: 'position', synthetic: true,
    payload: { cmd: 'k1', state: 'open', at: 231, boot: 'v1' }
  },
  {
    receivedAt: 236, device: 'BK', type: 'delivery', synthetic: true,
    payload: { id: 'b1', from: 224, to: 236, massKg: [10, 14], profile: 'bk1' }
  }
]

export async function runNarrative({ directory = defaultDirectory, onStep = null } = {}) {
  const runtime = await SteamRuntime.fromDirectory(resolve(directory))
  const steps = []
  const step = (t, title, fn) => {
    const out = fn ? fn() : undefined
    const record = { t, title }
    steps.push(record)
    onStep?.(record)
    return out
  }

  step(80, '回放随仓来件：R r0 / F f0 / D4 表计 / A7 adoption / r7 / V4 复位反馈 / M m8 / V-A 消费 / r7c 更正 / V4 闭合 / D6 / D5', () => {
    // 构造函数已按 receivedAt 顺序接入全部 13 条原始事件
    if (runtime.rawEvents.length !== 13) throw new Error('种子来件回放数量异常')
  })

  // ---- 情节 1：B8（食品厂 D5，S 级）提交下一笔 56 MJ 低碳认领 ----
  const b8Req = step(205, 'B8 提交低碳认领申请 REQ-B8-CLAIM-01（56 MJ）：受理时间 205s', () =>
    runtime.submitRequest({
      id: 'REQ-B8-CLAIM-01', kind: 'claim', order: 'B8',
      detail: { claimMJ: 56 }, note: '食品厂下一笔低碳份额申请'
    }, 205))

  // ---- 仿真补报：R 新批次 r8，路径包络可覆盖 D5 d51 见证区间 ----
  step(206, 'R 补报批次 r8（[170,186]，42~48 kg，profile p2），D5 考证成立', () =>
    runtime.ingest(CONTINUATION_EVENTS[0]))
  const b8Reeval = step(206, '按新证据重新核发 B8 认领：r8 保守可认证 84 MJ ≥ 56', () =>
    runtime.reevaluate('REQ-B8-CLAIM-01', 206))

  // ---- BK 备用洁净热源批次 b0 到件（为 A7 补配提供实物/保留量背景）----
  step(208, 'BK 补报批次 b0（[118,150]，20~26 kg，受 3 kg/s 与 75 MJ 保留量约束）', () =>
    runtime.ingest(CONTINUATION_EVENTS[1]))

  // ---- 情节 2：A7 对 V-A/r7c 更正办理账差，原厂认可补配 25.2 MJ ----
  const a7Makeup = step(209, 'A7 认可更正结论并申请补配：账差 25.2 MJ 从 BK-CERT 保留量补配', () =>
    runtime.settleVoucher({
      voucherId: 'V-A', choice: 'makeup', at: 209,
      approvedBy: 'A7-染整值班主管',
      note: '认可 r7c 校准后的较低可证明份额，同意以备用洁净保留量补配账差'
    }))

  // ---- 后续表计见证 ----
  step(212, 'D5 补报 d52 [212,218]：5.5~6.5 kg/s、5.3~5.7 bar、153~157°C，S 级合格', () =>
    runtime.ingest(CONTINUATION_EVENTS[2]))
  step(214, '总管 M 补报 m9 [213,219]：9.5~10.5 kg/s，证明切换评估期间主管连续供汽', () =>
    runtime.ingest(CONTINUATION_EVENTS[3]))

  // ---- 情节 3：C9（D6，L 级）提交改约，窗口 222 -> 230 ----
  const c9Change = step(216, 'C9 提交改约 REQ-C9-CHG-01：D6 窗口延至 230s', () =>
    runtime.submitRequest({
      id: 'REQ-C9-CHG-01', kind: 'change', order: 'C9',
      detail: { to: 230 }, note: '食品包装线工艺窗口延长 8 秒'
    }, 216))

  // ---- 情节 4：BK 接入阀 V5 切换演练：现场确认前先做安全规划 ----
  const planBefore = step(220, '提出 V5(k1) 开启、BK 限量叠加方案；现场反馈未到，规划结论 hold', () =>
    runtime.planSwitch({ device: 'V5', target: 'open', issuedAt: 220, cmdId: 'k1', mode: 'additive' }))

  step(225, 'V5 反馈 k1 moving @224（boot v1）', () => runtime.ingest(CONTINUATION_EVENTS[4]))
  step(228, 'D6 补报 d62 [223,229]：2.5~3.5 kg/s，为 C9 改约延长段提供到厂见证', () =>
    runtime.ingest(CONTINUATION_EVENTS[5]))
  step(233, 'V5 反馈 k1 open @231（boot v1）：现场确认完成', () => runtime.ingest(CONTINUATION_EVENTS[6]))
  const planAfter = step(233, '按当前 boot 开放反馈复核切换：连续性/容量条件满足，结论 go（BK 限流 1.5 kg/s）', () =>
    runtime.planSwitch({ device: 'V5', target: 'open', issuedAt: 220, cmdId: 'k1', mode: 'additive' }))

  step(236, 'BK 补报 b1 [224,236]（切换后备用热源运行记录）', () => runtime.ingest(CONTINUATION_EVENTS[7]))

  const report = buildReport(runtime, { steps, b8Req: b8Reeval, c9Change, a7Makeup, planBefore, planAfter })
  return { runtime, report }
}

function flowWindowMass(r) {
  const seconds = r.to - r.from
  return [r.kgS[0] * seconds, r.kgS[1] * seconds]
}

function orderSection(runtime, id) {
  const order = runtime.effectiveOrder(id)
  const { witnesses, heat } = runtime._witnessBundle(order)
  const evalResults = witnesses.compliance
  return {
    orderId: id,
    line: order.line,
    grade: order.grade,
    contractWindow: [order.from, order.to],
    minKgS: order.minKgS,
    claimMJ: order.claimMJ ?? null,
    accountBookedAt: [...runtime.ledger.vouchers.values()].find((v) => v.order === id)?.at ?? null,
    acceptedAt: runtime.requests.list().find((r) => r.order === id && r.kind !== 'change')?.acceptedAt ?? null,
    witnesses: witnesses.readings.map((r) => ({
      id: r.id, interval: [r.from, r.to], receivedAt: r.receivedAt,
      kgS: r.kgS, pBar: r.pBar, tempC: r.tempC,
      compliance: evalResults.find((c) => c.readingId === r.id)?.compliance
    })),
    adoptions: witnesses.adoptions.map((a) => ({ at: a.at, state: a.state, receivedAt: a.receivedAt })),
    firstWitnessAt: witnesses.firstWitnessAt,
    latestWitnessAt: witnesses.latestWitnessAt,
    delivered: heat
  }
}

function buildReport(runtime, ctx) {
  const a7Settlement = runtime.ledger.computeCorrectionSettlement(runtime.store, 'V-A')

  // 总管 M 读数：只证明多来路合计有汽到达；按其满足的最严品级 S 折算可交付热量区间
  const mainHeader = runtime.readings.filter((r) => r.device === 'M').map((r) => {
    const evalS = runtime.site.evaluateReading({ id: 'M', line: 'M', grade: 'S', minKgS: 0 }, r)
    const mass = flowWindowMass(r)
    const heat = runtime.store.heatFromReading(r, 'S')
    return {
      id: r.id, interval: [r.from, r.to], receivedAt: r.receivedAt,
      kgS: r.kgS, pBar: r.pBar, tempC: r.tempC,
      gradeSCompliance: evalS.compliance,
      massKg: [round2(mass[0]), round2(mass[1])],
      heatSMJ: [round2(heat[0]), round2(heat[1])],
      note: '总管为 R/F/BK 多来路合计，读数不拆分来源；热量按 S 级净焓区间折算'
    }
  })

  // D4 [120,125] 表计窗口的多来源候选：f0(F) 与 r7/r7c(R) 包络都相交 -> 混汽不可拆
  const d4Mix = runtime.store.candidatesForLineWindow('D4', R(120, 125))
  const d5Claim = runtime.requests.get('REQ-B8-CLAIM-01')
  const c9Change = runtime.requests.get('REQ-C9-CHG-01')

  const a7Section = orderSection(runtime, 'A7')
  const invariants = {
    voucherVAImmutable: runtime.ledger.vouchers.get('V-A')?.status === 'consumed' && runtime.ledger.vouchers.get('V-A').claimMJ === 86,
    b8AllocatedToR8: d5Claim?.adjudication?.allocatedAgainst?.batchId === 'r8',
    noVoucherTransferToB8: !JSON.stringify(d5Claim?.adjudication?.allocatedAgainst ?? {}).includes('r7'),
    a7ReconciledTo86: runtime.ledger.orderBalance('A7').recognizedMJ === 86,
    a7SupplyStillCompliant: a7Section.witnesses.length > 0 && a7Section.witnesses.every((w) => w.compliance === 'guaranteed'),
    b8Recognized56: runtime.ledger.orderBalance('B8').recognizedMJ === 56,
    c9ExtensionApplied: runtime.effectiveOrder('C9').to === 230,
    v4CurrentClosedV9: runtime.valves.current('V4')?.state === 'closed' && runtime.valves.current('V4')?.boot === 'v9',
    v4StaleV8Retained: runtime.valves.snapshot().V4.stale.length === 1,
    v5ConfirmedOpen: runtime.valves.confirmCommand('V5', { id: 'k1', target: 'open', issuedAt: 220 }).confirmed
  }

  return {
    generatedAtScenario: runtime.now,
    steps: ctx.steps,
    mainHeader,
    orders: ['A7', 'B8', 'C9'].map((id) => orderSection(runtime, id)),
    mixing: {
      d4Window: [120, 125],
      meter: runtime.readings.find((r) => r.id === 'd41'),
      candidateBatches: d4Mix,
      conclusion: 'D4 d41 窗口内 F 的 f0 与 R 的 r7/r7c 到达包络均相交，表计只能证明合格蒸汽到达，不能拆分单一来源；来源认领只能以批次证据+账户操作分别留证'
    },
    settlementA7: a7Settlement,
    b8Request: d5Claim,
    c9ChangeRequest: c9Change,
    switchDrill: {
      beforeConfirmation: { decision: ctx.planBefore.decision, constraints: ctx.planBefore.constraints.map(slimConstraint) },
      afterConfirmation: { decision: ctx.planAfter.decision, constraints: ctx.planAfter.constraints.map(slimConstraint), additiveHeadroom: ctx.planAfter.additiveHeadroom },
      valveV5: runtime.valves.snapshot().V5
    },
    carbon: runtime.ledger.snapshot(),
    valves: runtime.valves.snapshot(),
    invariants
  }
}

function slimConstraint(c) {
  const out = { level: c.level, code: c.code, message: c.message ?? null }
  if (c.order) out.order = c.order
  if (c.evidence) out.evidence = c.evidence
  if (c.allowedAddKgS != null) out.allowedAddKgS = c.allowedAddKgS
  if (c.reserveRemainingMJ != null) out.reserveRemainingMJ = c.reserveRemainingMJ
  if (c.mixingUntilS != null) out.mixingUntilS = c.mixingUntilS
  if (c.current) out.current = c.current
  if (c.device) out.device = c.device
  return out
}

// 人类可读文本报告（CLI demo 使用）
function formatConstraintText(c) {
  if (c.code === 'field-confirmed' && c.evidence) {
    const e = c.evidence
    return `阀门 ${c.device} 当前 boot 反馈 ${e.state} @${e.at}s（cmd=${e.cmd}, boot=${e.boot}, recv@${e.receivedAt}）`
  }
  return c.message ?? c.code
}

export function renderTextReport(report) {
  const lines = []
  const w = (s = '') => lines.push(s)
  w('════════════════════════════════════════════════════════════')
  w(' 园区供汽与低碳热份额认领 · 本地联调剧情报告（时间轴：场景秒）')
  w('════════════════════════════════════════════════════════════')
  w('\n【剧情时间线】')
  for (const s of report.steps) w(`  t=${String(s.t).padStart(3)}s  ${s.title}`)

  w('\n【客户订单与到厂见证】')
  for (const o of report.orders) {
    w(`\n● ${o.orderId}  支线 ${o.line}  品级 ${o.grade}  合同窗口 [${o.contractWindow[0]}, ${o.contractWindow[1]}]  min ${o.minKgS} kg/s${o.claimMJ ? `  认领 ${o.claimMJ} MJ` : ''}`)
    w(`  申请受理: ${o.acceptedAt ?? '—'}s   账户凭据入账: ${o.accountBookedAt ?? '—'}s   首次到厂见证: ${o.firstWitnessAt ?? '—'}s   最近见证: ${o.latestWitnessAt ?? '—'}s`)
    for (const v of o.witnesses) {
      w(`  表计 ${v.id} [${v.interval[0]},${v.interval[1]}] recv@${v.receivedAt} 流量${v.kgS} 压力${v.pBar} 温度${v.tempC} -> 品级符合性 ${v.compliance}`)
    }
    for (const a of o.adoptions) w(`  adoption order=${o.orderId} state=${a.state} at=${a.at} recv=${a.receivedAt}`)
    w(`  区间折算送达: 质量 ${o.delivered.massKg[0]}~${o.delivered.massKg[1]} kg，热量 ${o.delivered.heatMJ[0]}~${o.delivered.heatMJ[1]} MJ（保守可证 ${o.delivered.provableMJ} MJ）`)
  }

  w('\n【总管 M 合计读数与可交付热量】')
  for (const m of report.mainHeader) {
    w(`  ${m.id} [${m.interval[0]},${m.interval[1]}] recv@${m.receivedAt} 流量${m.kgS} 压力${m.pBar} 温度${m.tempC} -> 对 S 级符合性 ${m.gradeSCompliance}`)
    w(`     合计质量 ${m.massKg[0]}~${m.massKg[1]} kg；按 S 净焓折算可交付热量 ${m.heatSMJ[0]}~${m.heatSMJ[1]} MJ（多来路合计，不拆来源）`)
  }

  w('\n【总管混汽与来源范围】')
  w(`  D4 d41 [120,125] 候选批次：`)
  for (const c of report.mixing.candidateBatches) {
    w(`   - ${c.batchId}(${c.source}${c.supersededBy ? `，已被 ${c.supersededBy} 更正` : ''}${c.replaces ? `，更正自 ${c.replaces}` : ''}) 生产${c.production} 到达包络${c.arrivalEnvelope} 相交${c.overlapWindow} [${c.certainty}]`)
  }
  w(`  结论：${report.mixing.conclusion}`)

  w('\n【A7 / V-A / r7→r7c 更正结算】')
  const s = report.settlementA7
  w(`  更正前（按 r7 记录入账，凭据已消耗、不可转让）：声称 ${s.preCorrection.claimMJ} MJ；r7 热量区间 ${s.preCorrection.heatRangeMJ[0]}~${s.preCorrection.heatRangeMJ[1]} MJ，保守下界 ${s.preCorrection.provableLowerMJ} MJ，入账时支持=${s.preCorrection.supportedAtBooking}`)
  if (s.postCorrection) {
    const p = s.postCorrection
    w(`  更正后（r7c, profile=${p.profile}）：质量 ${p.massKg[0]}~${p.massKg[1]} kg；热量 ${p.heatRangeMJ[0]}~${p.heatRangeMJ[1]} MJ`)
    w(`  仍可证明的较低份额 = ${p.provableLowerMJ} MJ；账差 = ${s.differenceMJ} MJ（按上限 ${p.provableCeilingMJ} 仍缺 ${p.uncoveredAtCeilingMJ} MJ）`)
  }
  w(`  办理结果：V-A 保持 86 MJ 已消耗；ADJ/补配见碳账流水。A7 当前认可份额余额 = ${report.carbon.balances.find((b) => b.orderId === 'A7')?.recognizedMJ} MJ`)

  w('\n【B8 认领核发】')
  const b = report.b8Request
  w(`  请求 ${b.id} 状态=${b.status}；受理 acceptedAt=${b.adjudication.acceptedAt}s；到厂见证 witnessedAt=${b.adjudication.witnessedAt}s`)
  w(`  核发决定=${b.adjudication.decision}；分配=${JSON.stringify(b.adjudication.allocatedAgainst)}；分配单=${b.adjudication.allocationId}`)
  for (const r of b.adjudication.reasons) w(`   · ${r}`)

  w('\n【C9 改约】')
  const c = report.c9ChangeRequest
  w(`  请求 ${c.id} 状态=${c.status}；${c.adjudication.decision}；窗口 ${JSON.stringify(c.adjudication.proposed)} applied=${c.adjudication.applied}`)

  w('\n【切换安全演练 V5/k1】')
  w(`  现场确认前规划: ${report.switchDrill.beforeConfirmation.decision}`)
  for (const c of report.switchDrill.beforeConfirmation.constraints) w(`   [${c.level}/${c.code}] ${formatConstraintText(c)}`)
  w(`  现场 open@231(v1) 确认后: ${report.switchDrill.afterConfirmation.decision}`)
  for (const c of report.switchDrill.afterConfirmation.constraints) w(`   [${c.level}/${c.code}] ${formatConstraintText(c)}`)

  w('\n【阀门登记（含复位与迟到帧）】')
  for (const [d, v] of Object.entries(report.valves)) {
    w(`  ${d}: 当前=${JSON.stringify(v.current)} latestBoot=${v.latestBoot}；旧代际留存 ${v.stale.length} 帧`)
    for (const st of v.stale) w(`     stale: cmd=${st.cmd} state=${st.state} at=${st.at} boot=${st.boot} receivedAt=${st.receivedAt}（${st.reason}）`)
  }

  w('\n【碳账户与保留量池】')
  for (const v of report.carbon.vouchers) w(`  凭据 ${v.id} ${v.order} ${v.claimMJ} MJ @${v.at} 来源 ${v.sourceBatch} 状态=${v.status}`)
  for (const a of report.carbon.allocations) w(`  核发 ${a.id} ${a.order} ${a.mj} MJ <- ${a.sourceKind === 'batch' ? `批次 ${a.batchId}(${a.source})` : `池 ${a.poolId}(${a.source})`} @${a.at}${a.approvedBy ? ` 认可人=${a.approvedBy}` : ''}`)
  for (const a of report.carbon.adjustments) w(`  账差 ${a.id} ${a.order} delta=${a.deltaMJ} MJ @${a.at} ${a.kind}${a.makeupAllocationId ? ` 补配单=${a.makeupAllocationId}` : ''} ${a.approvedBy ? `认可=${a.approvedBy}` : ''}`)
  for (const [pid, p] of Object.entries(report.carbon.reservePools)) w(`  保留池 ${pid}(${p.source}): 总额 ${p.totalMJ} / 已配 ${p.allocatedMJ} / 剩余 ${p.remainingMJ} MJ`)
  for (const bal of report.carbon.balances) w(`  余额 ${bal.orderId}: 凭据 ${bal.voucherConsumedMJ} + 核发 ${bal.allocationMJ} + 账差 ${bal.adjustmentMJ} = 认可 ${bal.recognizedMJ} MJ`)

  w('\n【关键不变量核验】')
  for (const [k, v] of Object.entries(report.invariants)) w(`  ${v ? '✓' : '✗'} ${k} = ${v}`)
  w('\n报告结束。')
  return lines.join('\n')
}

export { round2 }
