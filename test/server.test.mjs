import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startServer } from '../server.mjs'

test('HTTP API：健康检查、状态快照、请求受理、剧情报告与面板', async (t) => {
  const { server, url } = await startServer({ port: 0 })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const get = async (p) => {
    const res = await fetch(new URL(p, url))
    return { status: res.status, body: await res.json() }
  }
  const post = async (p, body) => {
    const res = await fetch(new URL(p, url), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    })
    return { status: res.status, body: await res.json() }
  }

  const health = await get('/api/health')
  assert.equal(health.status, 200)
  assert.equal(health.body.ok, true)
  assert.equal(health.body.events, 13)

  const state = await get('/api/state')
  assert.equal(state.status, 200)
  assert.equal(state.body.counts.batches, 4) // r0 f0 r7 r7c
  assert.ok(state.body.settlementA7)

  // 种子运行时上提交 B8 认领：受理但证据待补（r8 不在种子数据中）
  const req = await post('/api/requests', { id: 'API-B8-1', kind: 'claim', order: 'B8', detail: { claimMJ: 56 }, at: 205 })
  assert.equal(req.status, 201)
  assert.equal(req.body.status, 'pending-evidence')
  assert.equal(req.body.adjudication.acceptedAt, 205)
  assert.equal(req.body.adjudication.witnessedAt, 201)

  // 结算接口（adjust 路径，避免污染池）
  const settle = await post('/api/settle', { voucherId: 'V-A', choice: 'adjust', approvedBy: 'API测试', at: 209 })
  assert.equal(settle.status, 200)
  assert.equal(settle.body.adjustment.deltaMJ, -25.2)

  // 切换规划接口：种子态无 V5 反馈 -> hold
  const plan = await post('/api/plans/switch', { device: 'V5', target: 'open', issuedAt: 220, cmdId: 'k1', mode: 'additive' })
  assert.equal(plan.status, 200)
  assert.equal(plan.body.decision, 'hold')

  // 完整剧情接口返回全部不变量
  const narrative = await post('/api/sim/narrative', {})
  assert.equal(narrative.status, 200)
  assert.ok(Object.values(narrative.body.invariants).every(Boolean))

  // 面板 HTML
  const htmlRes = await fetch(url)
  assert.equal(htmlRes.status, 200)
  assert.match(await htmlRes.text(), /园区供汽与低碳热份额/)

  // 未知路由 404，坏 JSON 400
  const missing = await get('/api/nope')
  assert.equal(missing.status, 404)
  const bad = await fetch(new URL('/api/requests', url), { method: 'POST', body: '{bad', headers: { 'content-type': 'application/json' } })
  assert.equal(bad.status, 400)
})
