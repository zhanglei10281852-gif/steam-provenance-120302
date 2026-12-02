# 园区供汽与低碳热份额认领

两处热源及三条供汽支线均为本地模拟，计量以时间段、净流量和蒸汽品级记录。

## 现场资料

- inputs/site.json 是设备能力、场地图和现场登记资料，字段按所在设备的单位读。
- inputs/telemetry.json 是设备观测来件。receivedAt 是网关收件时间，device 标识发送端，type 标识消息，payload 内的 at、readingAt、observedAt、sampleAt 或区间起止是设备观测时间。时间从场景起点按秒计算，各资料使用同一时间轴。原样保留补报与重送。

蒸汽表的质量及质量流量分别用 kg 和 kg/s，压力 bar，温度 °C，净焓 MJ/kg。蒸汽的净焓适用于匹配品级，干管和支线的时间由实际通过的路径解释。总管只能给多来路合计，不拆成单一来源。更正用 replaces 指向原区间。certifiableMJ 限制备用热源可认领量，和实物管路上限分别使用。consumption 是客户已经使用的凭据。

## 本地检查

使用 Node.js 22。读取工具会显示资料段、设备和来件数，可传入另一份包含两种 JSON 的目录。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

现有测试检查载荷读取、备用目录及坏记录提示。设备动作由本地合成数据和仿真定义。
