// 阀门反馈登记：原样保留全部位置来件；按 boot 代际与设备观测时间裁决当前状态。
// 设备复位（boot v8 -> v9）后，旧 boot 的迟到/重送反馈只作证据留存，不能覆盖当前状态。

function bootNumber(boot) {
  const m = /^v(\d+)$/.exec(String(boot ?? ''))
  return m ? Number(m[1]) : Number.NEGATIVE_INFINITY
}

export class ValveRegistry {
  constructor() {
    /** @type {Map<string, Array<any>>} */
    this.framesByDevice = new Map()
    /** @type {Map<string, number>} 已知最新 boot 代际 */
    this.latestBoot = new Map()
    /** 被判定为旧代际/迟到而未参与当前状态的来件（仍在原始事件日志中） */
    this.staleReports = []
  }

  ingest(event) {
    const p = event.payload
    const frame = {
      device: event.device,
      receivedAt: event.receivedAt,
      cmd: p.cmd,
      state: p.state,
      at: p.at,
      boot: p.boot,
      synthetic: event.synthetic === true
    }
    if (!this.framesByDevice.has(event.device)) this.framesByDevice.set(event.device, [])
    this.framesByDevice.get(event.device).push(frame)

    const prev = this.latestBoot.get(event.device) ?? Number.NEGATIVE_INFINITY
    const bn = bootNumber(p.boot)
    if (bn > prev) this.latestBoot.set(event.device, bn)

    if (bn < (this.latestBoot.get(event.device) ?? bn)) {
      this.staleReports.push({ ...frame, reason: 'older-boot-generation' })
    }
    return frame
  }

  devices() {
    return [...this.framesByDevice.keys()].sort()
  }

  frames(device) {
    return this.framesByDevice.get(device) ?? []
  }

  // 当前可信状态：最新 boot 代际内、按设备观测时间 at 最晚的一帧
  current(device) {
    const frames = this.frames(device)
    if (frames.length === 0) return null
    const latestBootNum = this.latestBoot.get(device)
    const currentGen = frames.filter((f) => bootNumber(f.boot) === latestBootNum)
    const pool = currentGen.length ? currentGen : frames
    return pool.slice().sort((a, b) => a.at - b.at || a.receivedAt - b.receivedAt).at(-1) ?? null
  }

  // 截至 asOf（设备观测时间轴）是否已有当前代际的目标位置确认
  isConfirmed(device, targetState, asOf = Infinity) {
    const latestBootNum = this.latestBoot.get(device)
    const hit = this.frames(device)
      .filter((f) => bootNumber(f.boot) === latestBootNum && f.state === targetState && f.at <= asOf)
      .sort((a, b) => a.at - b.at)
      .at(-1)
    if (!hit) return { confirmed: false, evidence: null }
    return {
      confirmed: true,
      evidence: { state: hit.state, at: hit.at, cmd: hit.cmd, boot: hit.boot, receivedAt: hit.receivedAt }
    }
  }

  // 命令是否已被现场反馈确认：当前 boot 内、同一 cmd、目标状态、观测时间不早于命令发出
  confirmCommand(device, command) {
    const c = this.current(device)
    const frame = this.frames(device)
      .filter((f) => bootNumber(f.boot) === this.latestBoot.get(device)
        && f.cmd === command.id && f.state === command.target && f.at >= command.issuedAt)
      .sort((a, b) => a.at - b.at)
      .at(-1)
    if (frame) {
      return {
        confirmed: true,
        evidence: { state: frame.state, at: frame.at, cmd: frame.cmd, boot: frame.boot, receivedAt: frame.receivedAt },
        current: c
      }
    }
    return { confirmed: false, evidence: null, current: c }
  }

  snapshot() {
    const out = {}
    for (const d of this.devices()) {
      out[d] = {
        current: this.current(d),
        latestBoot: `v${this.latestBoot.get(d)}`,
        frames: this.frames(d).map((f) => ({ ...f })),
        stale: this.staleReports.filter((s) => s.device === d).map(({ reason, ...f }) => ({ ...f, reason }))
      }
    }
    return out
  }
}
