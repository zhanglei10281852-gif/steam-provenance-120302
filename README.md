# 园区供汽与低碳热份额认领（本地联调项目）

两处主热源 **R（低碳）/ F（化石）** 经蒸汽干管 **M** 混合后，经支线 **D4**（染整厂 A7，L 级）与 **D5**（食品厂 B8，S 级）供汽；备用洁净热源 **BK** 经限量保留量接入；**D6** 是 F 直供 C9 的独立支线。全部模拟设备、表计、阀门反馈、客户申请与碳账户操作在一个零依赖 Node.js 22 项目中接通。

> 场景时间轴为从场景起点按秒计算的整数；`receivedAt` 是网关收件时间，载荷内 `at/readingAt/observedAt/sampleAt` 或区间起止是设备观测时间，二者分开使用。

## 快速开始

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund   # 无第三方依赖，可跳过
node inspect-inputs.mjs                                  # 查看随仓资料段/来件数/设备
npm test                                                 # 38 个 node:test 用例
npm run demo                                             # 运行完整剧情，打印中文报告
npm run demo -- --json                                   # 同一剧情的结构化 JSON
npm start                                                # HTTP API + 联调面板 http://127.0.0.1:8787
node src/cli.mjs narrative                               # 同 npm run demo
```

面板 `http://127.0.0.1:8787/` 提供状态轮询、认领/结算/切换表单与“运行完整剧情仿真”按钮；API 见下文。

## 目录结构

```
inputs/
  site.json          设备能力、管段拓扑与时滞、表计/品级阈值、客户合同、BK 保留量
  telemetry.json     13 条设备来件（原样保留补报、重送、迟到帧）
inspect-inputs.mjs   随仓资料读取与校验（既有测试覆盖，保持不变）
src/
  range.mjs          区间数学：所有测量/派生量保留 [lo,hi] 有依据范围
  site.mjs           SiteModel：拓扑路径、时滞包络、品级符合性、容量、碳因子资格
  provenance.mjs     BatchStore：delivery 批次、replaces 更正链、到达匹配、热量折算
  valves.mjs         ValveRegistry：position 反馈、boot 代际/复位、迟到旧帧裁决
  accounts.mjs        CarbonLedger：凭据、核发、账差、BK-CERT 保留池、补配
  requests.mjs       RequestStore + 受理/见证时间、表计见证汇总、容量承诺
  planning.mjs       SwitchPlanner：现场确认前的连续性/独立支线/混汽/限流核查
  runtime.mjs        SteamRuntime：接入来件并把全部子系统接到同一时间轴与操作
  scenario.mjs       确定性剧情脚本（13 种子事件 + 8 条合成动作）与报告
  cli.mjs            命令行：narrative/state/inspect/request/settle/plan/serve
server.mjs           node:http JSON API + public/index.html 联调面板
public/index.html    零依赖单页面板
test/                35 个新增用例（区间/考证/阀门/账户/请求/规划/剧情/HTTP）
inspect-inputs.test.mjs  随仓读取的既有 3 个测试
```

## 核心业务规则（全部由测试锁定）

### 1. 证据范围，不做过度判定

- 表计的 `kgS/pBar/tempC` 与批次 `massKg`、热源 `factorKgPerMJ`、品级焓都按区间读取；热量用
  `质量区间 × 净焓区间` 得 `[lo,hi]`，保守可认证量取**下界乘积**（如 r7c `[32,37] kg × L 级 [1.9,2.1]`
  → 热量 `60.8~77.7 MJ`，较低可证明份额 **60.8 MJ**）。
- 品级符合性分三态：`guaranteed`（下界即满足阈值）、`overlap`（范围跨过阈值，保留）、`fail`（上界仍不足）。
  例：D4 `d41` 温度 `[145,152]` 对 L（≥142）保证合格，对 S（≥151）仅范围重叠；D5 `d51` 对 S 保证合格；
  D6 `d61` 对 L 保证、对 S 温度不足。
- 管段时滞沿**实际路径**求和成区间包络：R/F/BK→D4 为 `[8,17]+[5,8]=[13,25]`，→D5 为 `[19,31]`，
  F→D6 直供 `[8,10]`。批次在某支线窗口内“可能供汽”当且仅当到达包络与观测/合同窗口相交，
  结论一律是 `possible` 候选集；总管 M 与支线表计只证明合计到达，**不拆单一来源**。

### 2. 更正链与 A7/V-A 结算剧情

- `r7`（`[105,129]`, 67~70 kg, p1）被 `r7c`（同区间, 32~37 kg, cal2, `replaces:"r7"`）校准更正；
  两版与全部原始来件都保留，`chain('r7') = [r7, r7c]`。
- 账户来件 `consumption V-A / A7 / 86 MJ @at=157 / source=r7` 是**已使用凭据**，不可变、不可撤销、
  **不能转给 B8**；其入账时 r7 按 L 焓保守支持 127.3 MJ ≥ 86。
- 更正后 r7c 只能证明 60.8 MJ（上限 77.7），账差 **25.2 MJ**（按上限仍缺 8.3）。两种合规处理：
  - `adjust`：A7 按可证明较低份额办账差，`ADJ` 记 −25.2，A7 认可余额 60.8；
  - `makeup`：**必须有原厂认可 `approvedBy`**，在 `BK-CERT` 池（`certifiableMJ=75`）尚有余额时补配
    25.2 MJ（`ALLOC`），同时记 `ADJ` 把账差结清，A7 余额回到 86；实物供汽合同不受碳账调整影响
    （`a7SupplyStillCompliant` 不变量）。
- 池余额不足或无认可分别抛错；批次核发也受其保守可认证量与已核发量约束，F 因子区间
  `[0.11,0.13] ≥ 阈值 0.03`，不能认领低碳。

### 3. B8 下一笔低碳申请与 BK 的有限范围

- B8（D5/S，窗口 [155,245]，min 5 kg/s，申请 56 MJ）在 t=205 受理（`acceptedAt=205`）；
  当时只有 `d51 [193,201]` 见证（`witnessedAt=201`），折算送达热量 80~123.2 MJ，但种子批次
  （r0/f0/r7/r7c）的 D5 到达包络都不覆盖 [193,201]，且 r7 更正链已被 V-A 占用 →
  请求状态 `pending-evidence`，系统**不自动动用备用池**。
- 仿真补报 R 批次 `r8`（[170,186]，42~48 kg）后，其 D5 到达包络 `[189,217]` 覆盖 d51，
  保守可认证 `42×2.0=84 MJ ≥ 56` → 重新核发 `ALLOC-001` 56 MJ 到 r8；受理时间与到厂见证分别留痕。
- BK 的“有限范围”是两个独立约束：碳认领池 **75 MJ**（补配 A7 25.2 后剩 49.8）与实物
  **maxKgS=3**（小于 B8 合同 min 5，故 BK 不能单独维持工艺窗口，只能限量叠加）。
  切换规划按最新 M 实测峰值上界核算叠加余量：m9 峰值 10.5、M 上限 12 → BK 叠加限流
  `min(3, 12−10.5)=1.5 kg/s`。

### 4. 设备复位、迟到帧与切换安全

- V4 三帧：boot `v8` 的 `x5/closed@97` 在 receivedAt=179 才到（旧代际迟到）；boot `v9` 的
  `x7/moving@146` 与 `x7/closed@186`。`ValveRegistry` 按 boot 代际与观测时间裁决：当前状态为
  v9 最晚帧 `closed@186`；v8 旧帧进入 `staleReports` 留存但不覆盖当前状态。
- `SwitchPlanner.plan()` 在把切换写进调度表之前核查：
  1. 在运窗口（`from ≤ asOf ≤ to`，含改约覆盖）是否有合格近期表计见证，失败即 block；
  2. `isolating` 切换必须存在**经证据确认**的独立支线（品级保证 + 流量下界 + 容量）；
     对 V4/D4 在 A7 在运时，D6 虽对 L 有品级保证，但 d61 流量下界 3 < A7 min 5，
     D5 无同窗口见证 → `hold`（`no-independent-branch`）；
  3. 叠加型 BK 接入按干管余量限流并报告保留池余额；
  4. 列出管内在途批次与最保守混汽截止时间；
  5. 阀门必须有**当前 boot、同一 cmd、目标状态且观测时间不早于命令发出**的反馈才算现场确认，
     否则 `field-confirmation-pending` block。剧情中 V5/k1 先 `hold`，收到 `open@231(v1)` 后 `go`。

### 5. 请求受理 vs 到厂见证；按实际已用容量核发

- 每条请求记录 `acceptedAt`（提交/受理场景时间）与裁决中的 `witnessedAt/firstWitnessAt`
  （支线上 flow 区间 `to` 与 adoption `at` 的最大值；A7 的 adoption `flowing@125` 与 d41 区间末端同为 125）。
- `supply` 申请：汇总同线重叠窗口的已承诺 minKgS（含改约）、表计实测流量范围、
  `lineCapacityKgS`（D4/D5 经 M 取 12；D6 单一直供 F 取 11）与品级符合性，给出
  `approved / approved-with-conditions / rejected` 与 headroom。
- `claim` 申请：以真实送达区间（表计窗口并集）折算热量，再做批次路径考证与占用排除；
  证据不足保持 `pending-evidence`，可在补报后 `evaluate` 重核，或由值班员 `reserve` 显式调用 BK 池。
- `change` 改约：校验新窗口/容量/证据后在运行时覆盖合同（**不改写 inputs 文件**），
  剧情中 C9 窗口 222→230，随后合成 d62 [223,229] 提供延长段见证。

## HTTP API（`npm start`，默认 127.0.0.1:8787）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查与当前场景时间 |
| `GET /api/state` | 完整快照：来件、表计、批次/更正链、阀门、碳账、请求、有效合同、A7 结算 |
| `POST /api/requests` | 提交 `{kind:'supply'|'claim'|'change', order, detail, at, id?}`，立即裁决 |
| `POST /api/requests/:id/evaluate` | 新证据到达后重新核发 |
| `POST /api/requests/:id/reserve` | 值班员显式从 BK-CERT 池核发 `{approvedBy, at}` |
| `POST /api/settle` | `{voucherId:'V-A', choice:'adjust'|'makeup', approvedBy, at, amountMJ?}` |
| `POST /api/plans/switch` | `{device:'V4'|'V5', target, issuedAt, cmdId, mode:'additive'|'isolating'}` |
| `POST /api/sim/narrative` | 在独立运行时跑完整确定性剧情，返回报告 JSON（10 项不变量） |
| `GET /` | 联调面板（静态 `public/index.html`） |

示例：

```sh
curl -s localhost:8787/api/state | jq '.settlementA7'
curl -s -X POST localhost:8787/api/requests -H 'content-type: application/json' \
  -d '{"kind":"claim","order":"B8","detail":{"claimMJ":56},"at":205}'
curl -s -X POST localhost:8787/api/sim/narrative | jq '.invariants'
```

## CLI

```sh
node src/cli.mjs narrative [--json] [--dir inputs]   # 剧情报告（不变量失败时退出码 1）
node src/cli.mjs state                               # 种子运行时快照
node src/cli.mjs inspect [dir]                       # 资料段/来件/设备
node src/cli.mjs request --order B8 --kind claim --mj 56 --at 205
node src/cli.mjs settle --voucher V-A --choice makeup --approve 'A7主管' --at 209
node src/cli.mjs plan --device V5 --target open --cmd k1 --at 220
node src/cli.mjs serve --port 8787
```

也可以传入另一份包含 `site.json` 与 `telemetry.json` 的目录做联调（所有命令与 `runNarrative({directory})` 支持）。

## 测试

```sh
npm test
```

`node --test` 自动发现根目录与 `test/` 下的 `*.test.mjs`，共 38 个用例：
随仓读取/备用目录/坏记录（既有 3 个）、区间数学、路径时滞与更正链、混汽候选、热量折算、
品级重叠、阀门 boot 复位与命令确认、结算双路径与池约束、请求受理双时间轨与核发、
改约与容量拒发、切换规划阻断/确认/混汽、完整剧情数值与 CLI 子进程、HTTP API 与面板。

## 仿真说明

随仓 13 条来件是既定历史事实；README 所述“设备动作由本地合成数据和仿真定义”由
`src/scenario.mjs` 的确定性脚本承担：它先按收件顺序回放种子事件，再按时间轴合成
r8/b0/b1 批次、d52/m9/d62 表计与 V5 阀门反馈，并交替执行 B8 申请/重核、A7 补配、
C9 改约、V5 切换规划（确认前后各一次）。脚本无定时器、无随机数，可被测试与面板重复执行。
