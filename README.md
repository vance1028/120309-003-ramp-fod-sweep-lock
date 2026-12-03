# 起降场工具回收和场面复检的局部分隔

## 现场口径

sweep 的 covered 为实际相机可见范围，old 的 line 由 survey 映射。tools 的 present 不是已确定归还。barriers 的 isolated、removed 只取现场确认。handoff 的 received 是各场地人员接受。场区使用项目合成状态，无真实起降许可。 routes 列出实际分隔与门，verified-route 是已实地走查入口到边界。workOrders 的 requested 是进入请求，不代表已入场。

## 本地终端

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 port。每个终端可使用单独的 JSON 资料文件。第二个参数可指定本机端口。

    node tools/local-site.mjs inputs.json
    npm test

GET /observations 按 stream 指定资料中顶层数组，cursor 为已读取条数，size 为页长（1 至 100）。响应包含原 records、下一游标 next 与 complete。游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST /receipt 接收含 id、payload 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回同 id 的 received。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料给出。
