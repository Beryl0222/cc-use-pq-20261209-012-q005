# 冬季活动接驳凭单工作台

用离线运营资料办理接驳计划、出票、车上核销与结账。样例为合成线路，时刻采用从活动开始到当前的整数分钟，无需访问实际售票或车载系统。

## 运行

Node.js 22，使用锁定的开发依赖。`npm run build` 编译，`npm test` 检查，`npm run acceptance` 可在本机以合成来件执行实际命令，`npm run relief` 运行灯会封路联程改签的端到端演练。运行 `node dist/src/cli.js --help` 查看入口。合成登记及运营包在 `tests/fixture.ts`，也可用 `convert` 把 JSON 运营包转换为 TSV。

## 运营资料

每项是 UTF-8 字段，以制表符分隔。字段可用双引号包住，内部双引号写两次。字段内可含制表符与换行，引号外采用 LF 或 CRLF。每条资料不超过 8192 字节。起止位置以原文件字节计，读取方式不改变物理范围。

- `open` 记录包号、来源和递增序号。
- `issue` 记录票号、同行组、起站、终站、出票时刻、到达时限、人数和需要的辅助席位。
- `board` 记录票号、车次、实际站点、核销时刻和辅助设备是否已就绪（0 或 1）。
- `cancel` 记录票号、时刻和事由，`note` 记录说明。
- `pass` 记录一份临时通行材料：材料号、切分号、通道起站、通道终站、种类（`close` 封闭 / `open` 解除 / `oneway` 单向 / `access` 无障碍开通）、生效起止分钟、单向允许方向（两站或 `- -`）、无障碍标志（0 或 1）。
- `change` 记录复核台的一次联程改签决定：票号、时刻、新车次、上车站、下车站、依据材料号逗号清单（可空）。落账时只新增一个车次票段并释放原未乘预留。
- `seal` 记录包号、事项数和摘要。摘要覆盖首行及每项的字段 JSON 数组和后接 LF。

完整封口且全部业务事项有效后，才接受运营包。相同来源的同包重传不会重复出票或核销。同行组按确切路线整组办理，按车次经过区间占用总席位和辅助席位。各段按公布时刻完成换乘，所需步行与进站时间均须满足。票价为该同行组路线的分段费用。以实际核销的票段核算费用，超过预定发车时点且未核销，后续保留不再可用。核账依据原文件和班车登记复算，摘要用于一致性检查。

## 灯会封路：临时通行材料与联程改签

跨河步行捷径中途封闭后，已搭首程的旅客不能再从入口重新发路线。复核台先收齐并校验临时通行材料，再用 `relief`（同义命令 `reroute`）按票单已实乘段出具接续办理。

复核单是 UTF-8 JSON：

```json
{
  "label": "复核批次名称",
  "at": 19,
  "materials": [
    {"id":"PM-01","split":"CrossRiver","edge":{"from":"Hill","to":"Dock"},
     "kind":"close","start":18,"end":10080,"dir":null,"stepFree":false,"note":"捷径封闭"},
    {"id":"PM-02","split":"StoneChannel","edge":{"from":"Steps","to":"Ice"},
     "kind":"oneway","start":28,"end":42,"dir":{"from":"Steps","to":"Ice"},
     "stepFree":false,"note":"无障碍段限时单向"}
  ],
  "positions": [
    {"ticket":"Gamma","at":23,"station":"Dock","confirmed":true,"passage":null,"toward":null},
    {"ticket":"Delta","at":24,"station":"Hill","confirmed":false,
     "passage":"CrossRiver","toward":"Dock"}
  ],
  "tickets": ["Alpha","Gamma","Delta"]
}
```

- `split` 是合并键：每份材料只作用于一个切分；同一切分的封闭/解除/单向/无障碍按时间窗合并，**不同切分的解除与封闭各自保留，绝不互相覆盖**。通道必须对应班车登记中的 `walks`，单向方向必须沿该通道端点。
- `positions` 是复核台现场位置报告：`confirmed:true` 的站点是更强的已知锚点（如已在河对岸 Dock 等待）；`confirmed:false` 且带 `passage/toward` 表示已在通道中途、未确认到站。
- 报告对每张票给出 `ridden`（已实乘段及核销点）、`anchor`（仍能抵达下一班的已知站点及确定性）、`disruptions`（原换乘被哪些材料/时间约束打断）、`options`（候选接续及方向/无障碍/时段/换乘时间/容量检查）和 `guidance` 步骤。每步标 `direct`（可直接使用）或 `confirm`（还要确认，如车载辅助设备就绪、到站报到）或 `blocked`。
- 决定分四类：`change`（存在凭有效材料即可兑现的**单一车次**接续，`decision.firm` 只含一个承诺车段）、`retain`（现场确认已在换乘站，原下一班仍适用）、`wait`（途中未确认到站：只给仍能兑现的分段指引，等到站后再全程改签，不锁车次）、`manual`/`none`。一次改签的 `firmCommitments` 恒为 1，不会占用两个不同车次的无条件承诺。

命令：

- `passages --request 材料或复核单.json`：查看各切分在 `at` 的合并状态与各通道检查。
- `relief --request 复核单.json`（或 `reroute`）：输出逐票指引与决定，只读、可任意复算。
- `seal-relief --request 复核单.json --output 改签复核回执.json`：要求来件无解析故障且至少一份材料，签发含输入摘要、班车哈希、复核单与报告的签名回执。
- `verify-relief --request 复核单.json --report 改签复核回执.json`：按原资料复算回执。

落账走运营来件：把 `pass` 材料包和 `change` 决定包（`change 票号 时刻 车次 上车站 下车站 依据号清单`）追加到 TSV 来件，重新 intake 后 `ticket --id 票号` 即可见：原已实乘段（带 `evidence`）、`changes[]` 中的新增唯一票段、被替换段与本次走得通的材料依据（含材料行字节坐标）。`change` 落账会释放原未乘预留、为唯一新车段占席，并复算换乘时刻与新段之后的步行收尾；同车相邻区间接续按公布到发时刻核销，后续 `board` 仍只认可适用站点、来源与换乘时间。`tests/relief.test.ts` 覆盖全部规则，`npm run relief` 执行完整情景演练。
