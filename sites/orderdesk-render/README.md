# Regent RV Orderdesk（Render 版）

`sites/orderdesk` 的可部署版本：业务逻辑完全不变，换了运行平台和存储方式。

| | 原版本（ChatGPT Sites） | 本版本（Render） |
|---|---|---|
| 运行 | Cloudflare Workers + vinext | Node 22（Hono）+ Vite 打包的 React 页面 |
| 登录 | ChatGPT 账号 | 默认不需要登录（打开网址即可用）；设 `REQUIRE_PASSWORD=1` + `APP_PASSWORD` 可恢复团队密码，会话 30 天 |
| 数据库 | `neworderschedule` 一个节点存整块 AES 加密 blob | `planningorderdesk` 按订单 / 日志 / 导入记录分节点存 |
| 每次保存 | 重新加密写回**全部**订单和日志 | 一次原子多路径 PATCH，**只写变化的节点** |
| 每次打开 | 下载 + 解密 + 解压全部数据 | 服务端内存缓存 + ETag（数据没变返回 304）+ gzip |
| 多人同时用 | 手动刷新 | 每 30 秒 / 切回窗口时检测新版本并自动刷新 |
| 防覆盖 | Firebase ETag | `revision` 版本号，同样报"数据已被更新，请刷新后重试" |

**没有改动的部分**（逐字复制）：`lib/order-engine.mjs`、`production-rules.mjs`、`planning-agent.mjs`、`mail-sync.mjs`、`outlook-report.mjs`、`crm-workbook.mjs`、`orderlist-export.mjs`、`planning-pc/` 全部文件。原有 52 个业务测试全部通过（`npm test`）。

## Firebase 数据结构

```
orderdesk/v2/
  revision            每次保存 +1
  savedAt
  orders/<chassis>    每台车一个节点，控制台可直接查看
  events/<id>         变更日志
  imports/<id>        导入记录
  meta                报告日期、同步状态
  blobs/<name>        refs / productionSources / orderlistExport / baselineOrders（gzip+base64）
```

Firebase 不保存 `null` 和空数组，所以这类值会被写成 `"%%null"`、`"%%[]"` 这样的占位字符串，读回时自动还原，保证数据和原版完全一致。

## 部署到 Render

1. **Firebase 服务账号**：Firebase 控制台 → 项目设置 → 服务账号 → 生成新的私钥，下载 JSON 文件。
2. **锁定数据库规则**：Realtime Database → 规则，粘贴 `database.rules.json`（全部拒绝）后发布。服务端用服务账号访问，不受规则限制；外部无法读写。
   > 目前这个库是公开读写的，任何人都能删数据，请尽快锁定。
3. Render → **New → Blueprint**，选这个仓库，**Blueprint Path 填 `orderdesk-render/render.yaml`**（仓库根目录的 render.yaml 是另一个版本）。按提示填写：
   - `FIREBASE_SERVICE_ACCOUNT`：粘贴整个 JSON
   - `APP_PASSWORD`：团队登录密码（只有设了 `REQUIRE_PASSWORD=1` 才生效；默认不需要登录）
   - `SESSION_SECRET`、`PLANNING_AGENT_TOKEN` 会自动生成
4. 部署完成后打开 `https://<服务名>.onrender.com`，直接看到排程页就说明部署成功（默认不需要登录）。

建议使用 **Starter** 套餐。免费实例空闲 15 分钟后会休眠，而 00:20 的电脑上传要求请求在扫描开始后 12 分钟内到达，冷启动有可能失败。

## 首次装入数据（新库是空的）

本地准备 `.env`（参考 `.env.example`，填写 `FIREBASE_SERVICE_ACCOUNT`），然后选择下面一种方式：

```bash
# A. 从旧网站迁移（推荐，保留全部历史）：需要旧部署的 ORDERDESK_KEY
ORDERDESK_KEY=<64位十六进制> node --env-file=.env scripts/migrate-legacy.mjs

# B. 从 Excel 基线重新初始化（与原 initialize.mjs 逻辑相同）
python scripts/prepare-baseline.py          # 生成 baseline.json（脚本里的路径需按需修改）
REPORT_DATE=2026-10-28 node --env-file=.env scripts/initialize-baseline.mjs baseline.json report.json
```

迁移脚本会解密旧数据、写入新库，再读回逐字节比对一致才算完成。目标库已有数据时会拒绝执行，除非加 `--force`。

备份 / 还原：

```bash
node --env-file=.env scripts/export-state.mjs backup.json
node --env-file=.env scripts/import-state.mjs backup.json --force
```

## Planning 电脑 00:20 定时任务

网站接口 `/api/planning-agent` 与原版完全兼容，电脑端程序不用改。按 `planning-pc/README.txt` 的步骤操作，只有两处不同：

- `Configure-Agent.ps1 -SiteUrl "https://<服务名>.onrender.com" -NodePath "..."`，**不要**加 `-PrivateSites`（Render 不需要 Sites 访问令牌）。
- 提示输入的令牌是 Render 环境变量里的 `PLANNING_AGENT_TOKEN`。
- 先运行 `Run-Agent.ps1 -VerifyOnly`，验证通过后在 Render 上把 `PLANNING_AGENT_ENABLED` 改为 `true`，再运行 `Install-Task.ps1`。

如果改用 Microsoft Graph 云端读信（`MAIL_SYNC_MODE=graph`），服务器会每 `MAIL_SYNC_INTERVAL_MINUTES`（默认 15）分钟自动同步一次，取代原来的 Cloudflare Cron。

## Orderdesk → Dealer Portal 的 schedule（2026-12-15）

Dealer Portal（dealerportal.onrender.com）的 Firebase `scheduling-dd672` 里的 `/schedule` 原来是 Planning Schedule Excel 的 Orderlist 复制过去的，现在改由 Orderdesk 写，字段按 Planning 的对应表（schedule.xlsx）。代码：`lib/portal-schedule.mjs`（生成）、`server/portal-schedule-sync.mjs`（写入）。

- **一车一行，不留空位，按 AU 完工时间排**（Planning 2026-12-15）：按 Forecast Production Date（产线澳洲下线）从早到晚写入，同一天按产线顺序，没有日期的放最后（按排产表顺序）。Portal 页面按数据库里的顺序显示，所以看到的就是这个顺序。只有顺序变了也会重新写。Portal 里有、Orderdesk 没有的车（比如 Orderdesk 还没收进来的新单）原样保留；Orderdesk 已取消的车删掉。
- **Orderdesk 更新的字段**：Chassis、Dealer、Customer、Model、Model Year、Order Received Date、Plans Sent to Dealer、Signed Plans Received、Request Delivery Date（ASAP 写空，Portal 空值本来就显示 ASAP）、Forecast Production Date（= 产线澳洲下线 auEnd；不在产线上的已完工车保留原值，其余空）、Regent Production（= 排产表的 Regent 生产）、Shipment（船没到港时写 `yyyy/mm/dd - 船名航次`，否则用排产表的 Shipment）。日期都写成 `dd/mm/yyyy` 文本。
- **SAP 的字段**：Sales Order Number（10 位）、Production Order（12 位，新字段，只有生产订单才写）、Vin Number（= SAP 的真实 VIN，Planning PC 每天推 SAP 时一起推，查询在 `planning-pc/Sync-SapGrGi.ps1` 的 `$vinSql`；原来这一列放的是生产状态文字，Excel 里划掉了，所以没有 VIN 的车这一列为空）。
- **划掉的字段直接删**（Planning 2026-12-15）：Order Sent to Longtree、Purchase Order Sent、Price Date、Index1、Rank1、Rank2，以及旧的 Vin Number 文字。**Excel 没列、Portal 还在读的**（BOM Number、3110_price、LT Salesorder number、PO Number、Vendor、PO Date）保留原值不再更新。其余（dealerprice、hotdip）删除。
- **什么时候写**：每天 07:00 / 22:00 排产表按产线覆盖之后、SAP Commerce 导入有变化之后、排产表页面「写入 Dealer Portal」按钮。只在内容有变化、产线所有数据源都读好时才写。
- **开关**：Render 环境变量 `PORTAL_SCHEDULE_SYNC=on`，加上 Portal 数据库的写入凭证 `PORTAL_FIREBASE_SERVICE_ACCOUNT`（scheduling-dd672 的服务账号 JSON）。没开时按钮只做预览。
- **安全**：每次写之前把原来的 `/schedule` 压缩备份到 Orderdesk 自己的 Firebase `orderdesk/portal-schedule/backups/<时间>`（留最近 10 份）；要写的车比现在少 10% 以上就不写。

## 订单来源：SAP Commerce（替代 CRM 邮件）

排产表的订单数据可以不再来自 00:20 的 CRM 邮件，而是来自 commerceSalesList 每天约 05:30 写入 Firebase 的 SAP 订单（`/commerce/index`）。服务器每 10 分钟看一次它的同步编号（每次只读约 1 KB，不复制数据），每次新同步只导入一次；导入用的还是同一个 `applyReport`，排产位、取消释放等规则完全不变（`lib/commerce-import.mjs`）。

| CRM 报告的列 | 现在怎么来 |
|---|---|
| 已签字 BUYER ORDERED | 这台车有未取消的采购单（PO） |
| 已出图 FACTORY DRAWN | 订单的首次出图时间 `firstFactoryDrawDate`（index 字段 `drawn`） |
| 新单 | 有订单但还没出图 |
| 取消 | 这台车的所有订单都已取消 |
| 车型（含 Bunks） | 按 CPQ 产品编码，对照 Orderdesk 里已有的 CRM 车型描述 |
| Dealer / 客户 / 交付日期 | `dealerCode` / `customer` / `expected` |

和邮件不同的地方：
- **新车在 SAP 生成订单时才出现**（邮件在报价阶段就有）。SAP 不允许这个接口账号读报价。
- **转配进行中的车不会被自动取消**（SAP 会先取消旧 Dealer 的订单，新订单过几天才有）。转配申请读不到时，当次不执行任何取消。
- **已完成的车不再改动**；一次要取消的在排车辆超过 3%（至少 20 台）时整次停止，防止 SAP 读取异常清空排产表。
- 只有首次下单日期 ≥ `COMMERCE_IMPORT_NEW_SINCE`（默认 2026-11-01）的车才会新建订单：SAP 里还挂着约 170 张 2024–25 年早已交付的旧单和测试门店的单。

切换步骤：
1. 先部署新版 commerceSalesList 并 Trigger Run 一次（index 多了 `drawn`、`expected` 两个字段；这一次会把全部车辆重写一遍）。
2. 部署本站后，打开「数据连接 → SAP Commerce 导入」，点 **预览**（不写入）。2026-11-30 的演练结果是 14 处变更、0 新增、0 取消。
3. 11-30 起线上默认就是 SAP Commerce（`NODE_ENV=production` 时自动开启，不需要设环境变量）：`/api/planning-agent`（CRM 邮件上传）会被拒绝，顶部状态和「数据连接」里不再显示邮件。在 Planning 电脑上停用 00:20 的邮件任务。**不要**关 `PLANNING_AGENT_ENABLED`，SAP GR / GI 上传（`/api/sap-grgi`）还要用它。
4. 回退：在 Render 把 `COMMERCE_IMPORT_ENABLED` 设为 `false`，重新启用电脑上的邮件任务即可。
5. 每次导入改了哪些车，在「转配核对」页面底部的「SAP Commerce 每日更新 · 订单变更」里按天查看（保留最近 7 次）。

内存：转配页面和导入预览都直接读服务器缓存的订单数据（`store.viewState()`，不复制），结果按数据版本缓存。之前每次请求复制一份约 16 MB 的订单 + 日志，在 512 MB 的实例上会被系统终止重启（表现为所有页面间歇 502）。

## 本地开发

侧栏最上方的「待办工作」分组中，Production Order Release 在「工作台」下方。「排程」分组从「排产表」开始。

### 待办工作 → Production Order Release（`/#production-order-release`）

页面通过 `GET /api/production-order-release` 读取两张清单。每张表可单独下载 Excel，右上角可合并下载到同一文件的两张工作表。搜索后仅导出筛选结果，清除搜索即可下载全部车辆。页面只读，实际生产订单仍在 SAP 中处理。

- **Planned Orders** 按产线的「澳洲生产」和「海运」分组，仅列出 SAP 仍为计划订单的车，显示车架号、销售订单号、阶段、集装箱、船名航次和墨尔本 ETA。销售订单号取 SAP 的 `salesOrder`。船运信息来自 Portal 的 `tmssystem`，没有船运记录时保留该车。
- **SRV / SRM · 澳洲未上线** 按车架号合并在排订单、产线和 Portal 房车排程，包含已收货但未上线的车辆。排除取消、完工、已发运、已有实际上线日期或已进入预装及后续工序的车。按车架号匹配 SAP 计划订单或生产订单的 `salesOrder`，支持按销售订单号搜索并导出。缺少销售订单号时页面显示「—」，Excel 中留空。澳洲生产周直接取 `motorhomeSchedule` 对应 SRV / SRM 页的 **Month / week commencing**。主排产已有记录但未分配生产周的车辆显示「订单池」，查不到记录的车辆显示「未录入主排产」。排程不可用时显示「—」并提示，避免误报。

「自动同步」默认开启，浏览器记住开关。页面可见时每 5 分钟读取 Portal 排程，切回页面时补做已到期的同步。「立即同步」通过 `GET /api/production-order-release?refresh=plan` 重新读取排程，等待读取完成后再显示。右上角「刷新全部」保留原有的全量刷新。同步仅读取数据，不导入订单或分配生产周。

### 维护 → SAP 名称维护（`/#sap-names`）

同一页维护三组规则。页面读取当前的 SAP Commerce 索引、已导入的订单、原始对照表和系统预设。名称归类以实际取到的 Customer 原文为准。SAP 读取失败时，页面提示数据来源并继续显示可用的记录。

- **BP → Dealer** 按 `dealerCode` 匹配新订单和转配申请。点击 Stock 名称数量，可查看该 BP 关联的库存名称。标为「仅转配核对」的旧代码原先只用于核对，明确保存后也用于新订单。
- **Customer 归类** 默认列出 Stock 名称，可切换到全部已收录的名称。可以指定 Stock 或保留原名，优先于品牌和公司名自动识别。同名规则跨 BP 生效，沿用大小写、标点、重复名称和末尾 Stock 的归一化逻辑。保留原名只控制导入文本，原文以 Stock 结尾时看板仍沿用原来的库存判断。
- **门店别名** 在转配核对时作为 BP 未匹配的后备，适用于 SAP 门店名和已导入的原始 Customer 门店名。

保存和恢复默认使用 `/api/sap-names`，校验会话、请求来源和数据版本。只更新 `refs.sapNames`，不回写 SAP 或 Portal，不批量修改订单或排产位。规则在下一次导入、客户改名或转配核对时使用，既有手动改名保护和转配流程保持不变。单台车改名仍在「工作台」中操作。

### 转配核对（`/#reallocation`）

把 Dealer Portal（schedule-final「Reallocation」页，Firebase `scheduling-dd672/reallocation`）的转配申请，逐台和邮件 CRM 报告核对，确认后才改 Orderdesk 排产表。每台车只看最新一条申请（×n 表示申请过 n 次，悬停看历史）。

| 分组 | 条件 | 操作 |
|---|---|---|
| 核对中（红色） | 未发运，CRM 报告的 Dealer ≠ 申请的新 Dealer，或 CRM 看不出 Dealer | 只提示，不能确认 |
| 等待确认 | 未发运，CRM 报告已显示新 Dealer | 勾选后「确认并更新排产表」 |
| 已在排产表 | 已在这里确认，或 Orderdesk 本来就是新 Dealer | 可撤回（只撤回这里确认的） |
| 已发运 | Portal 或 Orderdesk 的 Regent Production = Finished | 无需操作，默认收起 |

- **CRM Dealer**：每次导入 CRM 报告时额外保存 `Quote Dealer Store` 代码（`order.crmDealerCode`，不改变订单本身的 Dealer）；在这之前的数据，Stock 车用 CRM 的 C Customer 门店名判断（如 `REGENT RV - PERTH` = ST James），客户订单显示「看不出」，下一次导入后自动补上。
- **确认 = 改排产**：订单 Dealer 和它在 Orderlist 的那一行一起改成新 Dealer，**行号和预计生产日期不变**（车带着排产位走），写一条变更日志（`reallocation`）。产线 / Dealer 分析 / 库存预测都读订单 Dealer，所以会跟着变；已保存的库存调整确认会因输入变化而失效，需要重新保存确认。
- **手动添加转配**：只存在 Orderdesk（`blobs/reallocations.manual`），不发邮件、不写 Portal；和 Portal 申请一样走「核对 → 等待确认 → 确认」，确认前可删除。
- 不写回 Portal、CRM 或 SAP。Portal 申请每 2 分钟最多读一次；SAP Commerce（`COMMERCE_DATABASE_URL`，默认 saleslistforplanning，设为 `off` 关闭）每 30 分钟最多读一次，只作参考显示，不决定分组。
- **Portal 删除的申请**（2026-12-02）：Portal 的 Reallocation 页（`zyansaber/Donnieschedule`）把 Issue 列换成了 Delete 按钮，标了 Dispatched Status Issue 的申请会自动删除。删除时它把申请从 `/reallocation` 移到 `/reallocationDeleted/<chassis>/<id>`（带 `deletedAt`、`deleteReason`：`manual` 或 `Dispatched Status Issue`）。Orderdesk 只读这个节点：删掉的申请不再参与核对，在 History 里列为「Portal 手动删除 / 自动删除」；如果 Orderdesk 之前已经按那条申请改了排产表，页面顶部红色提示并提供「撤回」。节点不存在或读不到时照常工作。
- **Portal 改的客户名**（2026-12-02）：Portal 的 Reallocation 页可以改客户名，写在申请上（`customer` + `customerEdit: {name, previous, at, atIso}`）。Orderdesk 每 10 分钟（以及打开转配核对页时）读一次，按「更改客户名字」页同样的规则写进订单（原名进 `customerOriginal`，归类后进 `customer`，`customerManual` 防止被 SAP 导入覆盖），每个修改只应用一次（`order.portalCustomerEdit`）。`PORTAL_CUSTOMER_SYNC=false` 关闭。

### 产线列：Request Delivery Date

产线每个分组在 Model year 后面单独一列 Request Delivery Date，所有车都取 Orderdesk 订单自己的需求交付日期（Orderdesk 数据库，由 SAP Commerce 导入维护，和排产表的「需求交付」是同一个值）；ASAP、没有日期或没有订单显示为空。**不读 Dealer Portal schedule（上传的 Excel 排产表）里的 Request Delivery Date**（Planning，2026-12-02），所以 Excel 里手写的文字（如 Urgent）不会出现在这一列，滚动排产读到的也是这个日期。可排序，CSV 导出也带这一列。

### 排产表：变化筛选、需求交付 / 澳洲下线 / 是否接受

- **变化筛选**（2026-12-02）：新订单 / 已签字 / 未签字 / 取消，按所选时间范围统计（`lib/schedule-changes.mjs`）。只看签字、发图、PO、需求交付、车型、年款的变化；只改了客户名的订单，以及 Orderdesk 自己的排位、Forecast、转配记账都不列。已签字 / 未签字按订单现在的状态分，一个订单只会在其中一个里。
- **需求交付 / 澳洲下线 / 是否接受**三列紧跟车架号。澳洲下线 = 产线页的预计澳洲完工日期（`GET /api/line-dates`，缓存 5 分钟），晚于需求交付时标红。
- **接受 / 不接受**（`lib/request-decision.mjs`，`POST /api/request-decision`）：只对已签字、有具体需求交付日期、在产线上且还没在澳洲下线的车显示。接受 = 以后按这个日期排；不接受 = 随意排、优先级降低。**目前只记录**在订单（`order.requestDecision`）和变更日志里，不改任何排产时间。决定是针对当时的需求日期做的：SAP 改了日期，这台车回到待决定。「需求交付待决定」筛选列出全部可决定和已决定的车。

### 产线页：SAP Plan / Production order、MRP 日期、BOM 物料号、墨尔本港（2026-12-08）

- **Plan / Production order**、**MRP 日期**（所有页签）、**BOM 物料号**（澳洲生产、滚动排产线）：来自 SAP（`lib/sap-orders.mjs`），由 Planning 电脑的 `planning-pc/Sync-SapGrGi.ps1` 在推送 GR / GI 之后另外推送到 `POST /api/sap-orders`（同一个 token），存在 `orderdesk/sap-orders`。SQL：3111 工厂的计划订单 PLAF、生产订单 AFPO + AFKO + AUFK（删除标记的不要），通过销售订单行 10 的序列号（SER02 + OBJK，和 PGI 一样）或生产订单自己的序列号（SER05）对到车架号；同一台车有生产订单就显示生产订单。MRP 日期 = 订单开始日期（PSTTR / GSTRP，SAP MRP 按销售订单交付日期 VBAK.VDATU 倒推），交付日期显示在下一行。BOM 物料号 = 订单的物料号（MATNR）。这一步失败不影响 GR / GI。在 Planning 电脑上先跑 `Sync-SapGrGi.ps1 -VerifyOnly` 看 `plannedRows` / `productionRows` 和样例。
- **墨尔本港**（海运页签）：只看 Dealer Portal 船运页（tmssystem）——船状态 Arrived = 已到墨尔本港、等收货；集装箱有 3111 GR = 已收货；ETA 已过但船还没显示到港 = 未确认；其余 = 海上。飞书 Longtree 的到港日期不说是哪个港，不用（`lib/port-status.mjs`）。
- 去掉了「Production API（Rafael）」列。
- 表格高度跟着窗口：表格底部（含横向滚动条）一直在屏幕里，行在表格里面滚动（`src/components/use-fit-height.ts`，产线页和排产表）。

### 产线：Longtree 排产计划改从飞书读，不用再上传 Excel（2026-12-10）

- **来源**：飞书「生产海运总表」里的三个字段——`钣焊计划上线日期`、`总装计划上线日期`、`总装计划入库日期`——和实际日期在同一张表里，产线每 30 分钟读一次（`parseLongtree`，日期按北京时间）。Excel 排产计划表不用再导入，`scripts/extract-longtree-plan.py`、`scripts/add-longtree-plan-month.py` 不再需要。
- **排产锁定线**（Planning）：`钣焊计划上线日期` 有日期、还没上线的车进排产锁定线；没有日期的留在订单池（处理中 / 后续同以前）。已经上线的车（飞书有家具 / 钣焊 / 总装 / 入库实际日期）仍然是国内生产，海运、澳洲同以前。Portal 原来排在锁定线 / 滚动线、飞书却没有日期的车标「不在排产计划」。
- **顺序**（`longtreePlan`）：钣焊计划上线 → 总装计划上线（有具体日期的排在只写月份的前面）→ 总装计划入库 → 飞书序号。这个顺序同时是澳洲预计下线的排队顺序，也是「产线顺序 → 排产表」的顺序。
- **国内下线时间（计划）**：`总装计划入库日期`。还没有日期的照旧推算并标「推算」：总装计划上线 + 10 个工作日；总装计划上线只写了「总装N月计划」的，按钣焊计划上线 + 14 个工作日。「总装2月计划」的年份取钣焊计划上线之后的第一个 2 月（也认「2027年总装2月计划」「总装二月计划」）。
- **Longtree 排产计划列**：`#顺序 · 钣焊 日期`，下面是总装计划上线（日期或「N 月计划」）。
- **旧 Excel 快照**（`data/longtree-plan-2026-11-12.json`）不再决定锁定线和顺序，也不用更新。只剩一个用途：12-10 当天已经上线、飞书里没有计划日期的在产车（11 / 12 月计划的尾巴），国内下线时间继续显示原计划表的日期，直到下线（`LEGACY_PLAN_DAY`）。这些车都下线后可以把这个文件和两个脚本删掉。
- **保险**：飞书里一个「钣焊计划上线日期」都没读到时（刚启动还没读完、或者网站用的飞书应用看不到这几个字段），在旧 Excel 计划到期（2027-01-31）前暂时沿用旧 Excel 计划，产线和上线前一样，排产锁定线上方会提示「⚠ 飞书里没有读到…」；到期后锁定线为空，同样有 ⚠ 提示。读取飞书失败时 Longtree 标红，自动覆盖排产表、应用库存调整本来就要求所有来源正常，这时不会执行。

### 产线：SRV / SRM 澳洲下线按 Dealer Portal 房车排程的周，Towable 排在周围（2026-12-11）

- **SRV / SRM**（Planning）：澳洲下线时间 = Dealer Portal 房车排程页（`/motorhome-schedule/schedule/srv`、`/srm`）的「Month / week commencing」，固定不动，不再按月度数量往后排队。页面上标「Portal 排程 · SRM 周」。Portal 排程里找不到的车不给日期，标「Portal 排程里没有」。
- **这一列是 Portal 页面现算的**，不是存好的字段，所以把 Portal 自己的排程代码原样打包进来（`vendor/portal/portal-motorhome-schedule.cjs`，来源提交记在 `MOTORHOME_SOURCE_COMMIT`；Portal 改了排程逻辑后跑 `scripts/build-portal-motorhome-schedule.sh /path/to/dealertest2` 重新打包）。原来的看板包 `portal-board.cjs` 没动。
- **数据**：每 5 分钟读一次整个 `motorhomeSchedule` 节点（约 200 KB，原来只读其中的 plans/2026、plans/2027、models），Portal 那边挪了车几分钟内就跟上。
- **Towable 的产能按周算**：这一周的总产能（还是 Portal「Production & dispatch」的月度总数分到 VIC 日历的每个工作日）减去 Portal 在这一周排的 SRV / SRM 位置（没放车的空位也算），剩下的分给这一周的工作日；Towable 还是按原来的顺序（澳洲生产 → 海运 → 国内生产 → 排产锁定线 → 滚动）往里排。代码：`lib/campervan-schedule.mjs`。
- 库存调整（延期、取消、Reallocation）只动 Towable，不会把 SRV / SRM 挪离它的周。
- 读不到 Portal 排程时，自动退回原来的做法（SRV / SRM 按月度数量分到每天），澳洲生产页签上方会有 ⚠ 提示。
- 注意：Portal 有车排在 VIC 日历整周不上班的周（2026-12-11 读到：2027-01-04 周 5 台 SRM、2027-06-28 周 11 台 SRV、2027-12-27 周 4 个位置），这些照 Portal 的日期显示，那几周本来就没有 Towable 产能可扣。

### 产线列：国内下线时间——飞书「预计发布」手填优先，日历可以手工调整（2026-12-11）

- **手填优先**（Planning）：Longtree 会在飞书加一列「预计发布」。这一列手填了日期的车，国内下线时间用手填的日期，标「预计」；没填的继续用网站排出来的（飞书 `总装计划入库日期`，没有就推算）。顺序是：实际入库 → 手填预计 → 计划入库 → 推算。已下线的车只看实际日期。
- **列是按名字找的**（写这段时飞书里还没有这一列）：列名里带「预计发布」四个字就认（`预计发布`、`预计发布日期`…，有几列时先看名字最短的）。最后要是叫别的名字，在 Render 加环境变量 `LONGTREE_FORECAST_FIELD=列名`，不用改代码。国内下线时间列头的说明里写着现在读到几台、列名是什么。
- **认的写法**：飞书日期列、`2027-01-20`、`2027/1/20`、`2027.1.20`、`20270120`、`2027年1月20日`；文本里不带年份的 `1月20日`、`1/20`、`1.20`、`01-20` 取今天往前 90 天之后的第一个这样的日子。不是日期的字（「待定」等）不覆盖，只作为备注显示在车的详情里。数字列里的 `1.2` 不认（分不清是 1.2 还是 1.20）。
- **会影响顺序的只有国内生产这一段**（`cnForecast`、`cnFinishKey`）：手填日期顶替计划入库日，所以国内生产组里的先后（也就是澳洲预计下线的排队）会跟着手填日期走。排产锁定线的顺序还是只看钣焊计划上线日期。推算日期照旧只用于显示。
- **日历手工调整**：`data/cn-work-calendar-adjust.json`，在 `cn-work-calendar.json`（来自日历 Excel）之上生效。`off` 里的日期不排产，`on` 里的日期排产，写法 `"2027-01-28": "原因"`。日历是我们预测的，以后要改就改这个文件再提交，不用重新生成；重新跑 `extract-cn-work-calendar.py` 也不会动它（脚本最后会列出这些调整，并标出新日历已经一致、可以删掉的）。文件写坏了（不是合法 JSON）不会让页面挂掉：日志里有一行提示，按没有调整算。
- **现在的调整**：2027-01-28、01-29 不排产（飞书计划这两天没有排车；按原日历，「总装2月计划」的 52 台里有 26 台会落在 1 月底）。影响的只是推算日期：鼠标停在「推算」上会写明跳过了哪几天。

### 产线列：国内下线时间按国内工厂工作日历推算（2026-12-09）

> 2026-12-10 起计划日期来自飞书（见上一节）；下面说的「计划表」现在指飞书的计划字段，推算规则不变。2026-12-11 起日历可以手工调整、飞书手填的「预计发布」优先（见上一节）。

- **日历**：`data/cn-work-calendar.json` 来自 Planning 的《国内工厂工作日历_2027.xlsx》（2026-12 到 2027-12）。工作日 = 上班 + 周六增班 + 调休上班；周末休息、法定假期、工厂停排不算。换日历或加新年份：`python3 scripts/extract-cn-work-calendar.py <日历.xlsx> [更多.xlsx] data/cn-work-calendar.json`（脚本会核对有没有漏天、星期对不对，并打印每月工作日和目标工作日）。
- **Longtree 的节奏**（`lib/cn-calendar.mjs`）：钣焊计划上线 → +4 → 总装计划上线 → +6 → 总装计划下线 → +4 → 总装计划交付，都是工厂工作日。用这份日历核对 2026 年 12 月、2027 年 1 月的排产计划表，449 / 383 / 473 台全部吻合（包括跨 12-29 到 01-03 停工的车）；`test/cn-calendar.test.mjs` 每次都会核对，加了新月份后不吻合会报错。
- **推算**：计划表里没有具体下线日期的车（只写了「总装2月计划」或什么都没写），按表里的 **总装计划上线 + 10 个工作日** 推算；没有总装计划上线、但表里已经把它算进某个月，或者它的钣焊计划上线晚于所有已排总装的车（计划表最后几天的车），按 **钣焊计划上线 + 14 个工作日**。起点或结果超出日历范围就不推算。
- **不推算**：同一天或更晚钣焊的车都排了总装、唯独它没排的车（现在是 SRV、SRM24.1、SRM 25.1 - Fiat），说明不走这个节奏，这些车型一律不推算。不在 Longtree 计划表里的车（滚动排产线、订单池等）也没有日期。
- **页面**：国内下线时间列显示「推算 2027-02-18」（鼠标停留说明是从哪个日期加了几个工作日）；推算出的月份和表上写的月份不一样时加「表上 2 月」。表里已有的计划日期、已下线的实际日期不变。「按国内下线排序」和点列头排序会用推算日期。
- **只用于显示**（`cnPlanCalc`，和 `cnPlanEnd` / `cnPlanMonth` 并列）：服务器端的分组默认顺序、澳洲预计下线的排队、「产线顺序 → 排产表」、库存调整 / 滚动排产的指纹都不看推算日期，所以上线后这些都不会变。
- 排产锁定线的「Longtree 排产计划」列加宽到 192，两列的文字都限制在自己的格子里（`pl-fit`）：之前「钣焊 … · 总装 …」会压到国内下线时间上。

### 排产表按产线顺序自动覆盖（2026-12-03）

排产表（Orderlist）自动跟着产线排序：生产环境每天覆盖两次：悉尼时间（澳洲东部时间，含夏令时）早上 07:00、晚上 22:00（`ORDERLIST_AUTO_HOURS="7,22"` 可改），每个时间点之后第一次成功读到全部产线数据时，产线顺序和 Orderlist 不一致就按「产线顺序 → 排产表」同样的规则覆盖（只动在排的 Towable 订单；SRV / SRM 不进 Orderlist；订单池、处理中、后续排产保持原行）。任何一个产线数据源没读到就不覆盖。自动覆盖的变更记在每台车自己的历史里（`migration: true`），不进「当日变更」。排产表上的「覆盖 Orderlist」按钮和「撤回上次覆盖」照常可用；撤回后，这个时间段不会再自动覆盖，到下一个时间点再按产线覆盖。`ORDERLIST_AUTO_SYNC=false` 关闭。

### 排产表：Regent 生产（实时状态）

排产表的「Regent 生产」（`order.productionStatus`）原来是建库时（2026-11-04）从 Planning Schedule Excel 的 Orderlist D 列导入的快照，之后没有更新过。2026-12-03 起由 `lib/live-production-status.mjs` 用产线页已经在读的实时数据维护，规则和 Excel 的公式相同：

| 状态 | 依据 | 来源 |
|---|---|---|
| Finished | SAP 出库（PGI / GI）日期 | Planning 电脑推送的 SAP GR/GI |
| Ready for Dispatch | 澳洲生产库位 `transport` | 澳洲生产系统 API |
| Production Commenced Regent | 库位 `production`、`qc` | 澳洲生产系统 API |
| Van Arrived | 库位 `received`、`pre-assembly`、`caravan-store`；或 SAP 已收货（GR）但生产系统还没有库位 | 澳洲生产系统 API / SAP |
| Van on the sea | 产线把车放在「海运」 | Longtree 飞书、Shipment |
| Production Commenced Longtree | 产线把车放在「国内生产」 | Longtree 飞书 |

- 优先级：SAP 出库 → 澳洲库位 → 其余（和 Excel 一致）。库位对应表是 Planning 给的（即 Excel 的 Reference 表）。
- **只有证据才改状态，缺数据不改**：Finished 不会被改回（Excel 里手工维护的 Dispatch Special 名单没有数据源，已有的 Finished 保留）；有库位时状态跟库位走（从 Transport 退回 QC 会变回 Production Commenced Regent）；GR、海运、国内生产只会让状态往前，不会往回，也不会清空。
- Finished 会让订单变成 `completed`，从「在排」里出去；SAP Commerce 导入不再改已完成的订单；「更改客户名字」页默认不列已完成的订单（勾「包括已完成订单」可见）；转配核对算作已发运。
- 服务器最多每 30 分钟跑一次（生产环境），四个数据源（SAP、澳洲生产系统、Longtree、Portal 看板）有任何一个没读到就整轮跳过；没有变化不写库。每次改动写一条事件（`sourceKind: production-live`，`migration: true` = 记账，不进「当日变更」和排产表的变化筛选，订单自己的历史里能看到），最近一次在 `meta.productionStatusSync`。`PRODUCTION_STATUS_SYNC=false` 关闭。
- SRV / SRM 优先核对 Dealer Portal 的澳洲出库记录（`pgirecord`）。按车架号匹配到有效的 PGI 日期后，标记为 Finished 并移出在排。出库日期单独显示，不充当实际下线日期。未发运车辆按澳洲库位更新，Transport 仍为 Ready for Dispatch。缺少库位时保留已有状态，仅用 Longtree 填补空白。已完成和已取消订单保持不变。

### 滚动排产线

在「产线」中可以应用仍然有效的已保存库存调整方案。没有有效方案时，产线保持原排产，不能生成新的按数量滚动排产。已保存的排产快照仍可查看。

确认快照持久保存原计划版本、确认人、确认时间、各类动作数量和用于库存重放的完整报告（移除库存池不生产行）。按数量自动排产读取该快照，结果及PDF记录确认版本和调整明细。再次保存生成新版本，或者订单/库存/产能/日期/设置变化后，旧确认失效，须重新保存并确认。确认不会直接执行SAP/CRM取消、延期或转配，仍以这些已确认调整落实为计算前提。

在滚动线输入本期**总数量**（Customer + Stock），设置**每周客户比例**（0–100%，默认35%），点击「按数量自动排产」。未锁定、未进入实际产线的已签字Towable客户单与Stock先留在库存订单池，未生成前不占滚动产能。生成后只将本期选中车辆放入滚动线，未选中的继续留池。

本次数量是硬目标：只有真实订单数量恰好等于输入数量才会保存，不保存83/180之类的部分方案，也不以待建订单、重复车架号或SRV/SRM凑数。每周按目标比例及累计整车取整穿插客户。客户仍按签字图接收日期排序，条件为CN＋海运＋AU周期、需求交付日期 ≤ AU下线日期；库存池原Forecast是可重排的历史计划日期，不再当作生产锁。无需求日期/ASAP/Urgent为尽早，无法解析的交付备注待核对。

在已有AU产能及已保存库存预测范围内搜索后续周。未决在途/在产/锁定车辆按原到货日期计入库存预留，没有日期时从今天保守计入，不再因一家店有待核到货就禁止整家店补货。先补直营、JV、Independent的Ideal缺口；达到Ideal后，剩余Stock按最低预计库存峰值/Ideal逐台均衡分配，再比较平均交付覆盖和车型缺口。原Ideal倍数上限和单车型缓冲改为参考成本，不截断本次数量；推荐车型优先，必要时用非推荐车型并在报告披露。暂停接收、缺少有效Ideal/运输时间、未签字、实际生产/到店、重复和取消等资格限制继续有效。

尚未锁定的直营库存池Stock可在直营店之间做计划接收Dealer调整，原Dealer保留在排产明细中；不会修改CRM/SAP订单。JV和Independent已有订单仍保留原Dealer。真实订单或有效产能确实不足时整次生成报错并保留上次方案，要求补齐数据，不把部分结果保存成完成。

「**下载排产报告 PDF**」下载这次保存的计算快照（英文、A4横向）：目标与已排数量、Customer / Dealer Stock、每周比例、直营/JV/Independent及各店的预计Stock、Stock/Ideal、Stock/近三个完整月平均Stock交付（覆盖月数）、待新建Stock落实后的覆盖、Model与Model range数量、每店库存峰值倍数及完整订单/计划转配明细。各组使用同一库存日期，组倍数按库存及分母分别加总后相除，零/缺失分母为N/A；待核到货预留数量、非推荐车型和计划转配数量明确披露。报告以已保存取消、延期和调拨意见落实为前提。来源或意见变化后需重新生成；旧PDF为保存时快照，不自动变成新计算结果。

自动安排只改变Orderdesk排产意见，不写入CRM取消、生产或运输系统。未选中的已签字Customer在后续排产，未选Stock留库存池。补单尚未建单/签字，不计实际订单或已占产能；超库存的候选不设生产日期。已保存安排和来源指纹关联，资料、意见或产能变化会暂缓并要求重新生成。支持撤回，保留最近5次方案；排产计算在独立工作线程执行，健康检查及页面读取可继续响应。

Customer在符合生产周期的候选中优先安排Urgent，再按Request Delivery Date、原排产顺序选择；要求日期变更后需重新生成。

未启用按数量排产时，所有经销商已签字、客户名非空且不以Stock结尾的Towable Customer按排产表顺序入线。Stock须先保存库存调整意见，再从符合条件的补货建议中勾选并确认；保持Stock类型，标记意见版本和预计完工/到店日期，可撤回。SRV/SRM不进入新滚动安排，Traralgon不接收Stock。未签字订单在处理中，客户名为空的处理记录不显示，也不计入列表数量或CSV。原已锁定和实际生产/运输阶段保留。

```bash
npm install
FIREBASE_DATABASE_URL=memory:// LOCAL_DB_FILE=.local-db.json FIREBASE_ROOT=demo node scripts/seed-demo.mjs --force
FIREBASE_DATABASE_URL=memory:// LOCAL_DB_FILE=.local-db.json FIREBASE_ROOT=demo npm run dev:server   # :3000
npm run dev:client                                                                                  # :5173
npm test
```

默认不需要登录：任何人打开网址都以「Planning」身份使用（11-18 起）。要恢复密码，在 Render 环境变量里加 `REQUIRE_PASSWORD=1`，并保留 `APP_PASSWORD`（≥ 8 位）和 `SESSION_SECRET`（≥ 32 位）。Planning 电脑上传用的 `PLANNING_AGENT_TOKEN` 不受影响。

## 工作台（2026-12-18）

工作台按车架号与「产线」页所有可见分组比对，忽略大小写、连字符和空格。工作台的 SRV / SRM 新订单会保留 Motorised 队列中仍没有排产周的有效订单，标记「待分配档期」。这些订单即使已出现在锁定线、后续排产等分组或超过 30 天也会保留。已分配未来档期的订单在产线可见后从新订单列表隐藏。改客户名仍按产线可见车架号过滤，其他车型照常显示。刷新工作台会重新比对。过滤只影响工作台，订单、审批记录、产线和独立的「更改客户名字」页保持不变。

四个标签共用 `GET /api/workbench`（`lib/workbench.mjs`）。改名列表另从 `GET /api/dealer-customers?all=1` 加载，按工作台返回的 `lineCampervans` 过滤。

| 表 | 内容 |
|---|---|
| 其他新订单 | 除 SRV / SRM 以外的新订单，默认筛选「有需求交付日期」。 |
| SRV / SRM 新订单 | 显示待分配档期的订单和未在产线出现的新订单，包括未填交期的订单。标签总数含超过 30 天的待排订单。 |
| SAP 待办 | 海运中 / 已到澳洲的车里，SAP 没有可用 Production order 的：完全没有订单、只有 Plan order、Production order 的 MRP 日期还是 2050。带集装箱号、船名航次、墨尔本 ETA。国内的车也能看，仅供参考。 |
| 改客户名 | 修改在排订单的客户名，查看近 30 天来自 SAP Commerce、Dealer Portal 和 Orderdesk 手改的变更。 |

两个新订单标签分别统计近 30 天收到的订单和待确认交期的订单。超过 30 天仍待确认的订单也保留在清单中。**2026-12-18 起收到的订单，点「同意」后排产表和 Dealer Portal 的 schedule 才显示需求交付日期。** 更早的订单没决定时照旧显示。点「不同意」后隐藏日期，原始数据保留。起始日期由 `lib/request-decision.mjs` 的 `APPROVAL_SINCE` 控制。

客户名的规则：

- **五家直营店**（ST James、Geelong、Frankston、Launceston、Traralgon）以 SAP Commerce 为准：Commerce 里的名字一变，就替换掉手改的名字。
- **其他 dealer** 在 Dealer Portal 自己的订单列表里改（dealertest2：`orderCustomerNames/<dealer>/<车架号>`）。Orderdesk 每 10 分钟读一次这个节点，改完以后这台车的客户名不再跟 Commerce 走，并马上重写 Portal 的 `/schedule`。`DEALER_PORTAL_NAMES_SYNC=false` 可以关掉。
