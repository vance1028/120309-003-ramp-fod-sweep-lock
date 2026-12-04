# 起降场工具回收和场面复检的局部分隔

本地维修交还与复检编排。处理信标底座更换后的隔离、具名工具领用/归还、分区扫描、
异物复检、跨区工具影响与实际场区交还；全部资料为合成数据，无航行控制、无真实起降许可。

## 现场口径

- `sweep` 的 `covered` 为实际相机可见范围（仅证明该条带姿态正确），`blocked` 为雨中被遮侧；
  旧车 `line` 由 `survey` 映射到场区，只证明走过的条带。
- `tools` 的 `present` 只是工具板槽位占用，不识别工具序列号，不能证明还入的是本班领用的那件。
- `barriers` 的 `isolated`、`removed` 只取现场确认；失联不改变围挡与隔离令。
- `handoff` 的 `received` 是各场地人员接受；`verified-route` 是已实地走查入口到边界。
- 场区使用项目合成状态。`routes` 列出实际分隔与门。`workOrders` 的 `requested` 只是进入请求，不代表已入场。

## 运行

Node.js 24，无第三方依赖。第三参数可选事件 JSONL 路径，给定时事件持久化、重启续用。

    node tools/local-site.mjs inputs.json 8080
    node tools/local-site.mjs inputs-new-site.json 8081 ./data/events.jsonl
    npm test          # 14 项单元/集成测试
    npm run scenarios # 两个场区的完整规则演练（含拒绝路径）

## 既有来件终端

GET `/observations` 按 `stream` 指定资料中顶层数组，`cursor` 为已读取条数，`size` 为页长（1 至 100）。
游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST `/receipt` 接收含 `id`、`payload` 的 JSON，回 HTTP 202 同 id 的 `received`。
该回执仅证明字节已收到，真实现场与业务进度分别由各端资料与编排事件给出。

## 编排 API（只增事件 + 哈希链）

启动时合成来件固化为领域事件；班组办理经 POST `/api/commands` 追加事件，
规则违例回 HTTP 422（`code` + 中文 `msg`），不产生半截状态。事件带 `prevHash/hash`，
证据更正只追加替代事件，旧件物理保留；`/api/events` 与 `/api/reconcile` 随附链校验。

| 方法/地址 | 用途 |
| --- | --- |
| POST `/api/commands` | 办理命令（见下） |
| GET `/api/state` | 当前归约状态（场区、工具台账、维修单、复检单、证据、进场） |
| GET `/api/boundaries` | 允许进入的边界：各门阻挡场区、可放行性、在办班组、具名保管、设备替身状态 |
| GET `/api/handback/:sector` | 交还核验逐项理由（200 可交 / 409 附拒绝码），`?witness=true` 记双人目击 |
| GET `/api/coverage/:sector` | 已证条带、被遮条带、缺失条带 |
| GET `/api/impact/:toolId` | 跨区工具影响：原区欠哪份实物、发现区受影响检查、仍有效的独立部分 |
| GET `/api/reconcile` | 历史核对单：未改动有效证据、后发现失物影响、当前新通行条件 |
| GET `/api/events` | 事件流与哈希链校验 |
| POST `/api/feed/ingest` | 追加另一份合成来件（新场区联调用） |
| GET `/health` | 事件数与链状态 |

命令 `type`：

- 维修与围挡：`maintenance.apply`（`mode`: `equipment` 纯设备复检 / `witness` 双人目击）、`barrier.set`
- 具名工具：`tool.issue`、`tool.board`（槽位）、`tool.locate`、`tool.custody`（须 `physical:true`）、
  `tool.return`（须回原区且由当前保管班办）、`search.request`（只登记，不核销）
- 扫描与异物：`scan.record`（`source: device|manual`，替身离线拒绝设备扫描）、`fod.report`、`fod.clear`
- 复检与证据：`recheck.open/post/close`（岗次不齐不能关单）、`evidence.add`、`evidence.correct`
- 通行与交还：`entry.request/receipt/release`（放行须实地）、`route.verify`（实地走查）、
  `sector.handback`、`decision.record`（`policy: bypass|hold-scope`）
- 替身：`proxy.offline`、`proxy.restore`

## 固化的现场规则

1. 槽位占用与寻找请求都不核销工具；保管责任仅在实物交到手时转移，远程签收一律拒绝。
2. 扫描通过只证明可见条带姿态正确；被遮条带补扫前、围挡未撤、异物/复检未闭环、具名工具未回箱，
   或共用门仍被隔离时，交还逐项拒绝，不能给依赖共用门的巡检车下达不可能完成的交还。
3. 独立/侧门且证据充分的部分可先交地勤；侧门只约束人行子区，不被父区共用门围挡连坐，
   但须先有 `bypass` 决定与旁路实地走查。备选 `hold-scope` 保留原范围、原门与西段一次交还。
4. 后补影像实际覆盖另一区时挂原检验单复核；已交证据不可无痕覆盖，更正件另存并标记替代关系。
5. 设备替身失联后已开始的维护仍可能持有工具与隔离令：设备扫描被拒、全场不按最新扫描判开放，
   人工条带可继续办，边界查询仍可本地回答谁在办理、能进哪里。
6. 跨区找回工具时，核对原区缺的实物（回原区核销）、发现区受牵连的已接收检查（开复检）、
   以及与本次无关、独立通道仍有效的部分。
