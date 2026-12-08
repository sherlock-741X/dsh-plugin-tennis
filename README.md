# dsh-plugin-tennis

> v0.4.0：三模式页签（立即预订 / 监控捡漏 / 预约开抢）+ 时间窗口 × 期望场次 × 优先级排序 + 亮暗双主题适配。

江南体育中心（杭州滨江）网球场地助手 —— DSH 插件。纯 TypeScript，无 Python、无浏览器、无外部可执行文件。

**定位：插件是唯一引擎（2026-12-08 起）。** 查询、订阅、定时、token 保活全部在插件内完成；
旧的 Python 引擎 `/opt/tools/tennis-booking`、它配套的 cron 监控与 SSH 推送链已整体下线并删除（2026-12-08），
token 入库只剩两条路：页签里填，或把 JWT 交给 AI 用 `tennis_token action=set` 写入。

## 能力

| # | 能力 | 工具 | 说明 |
|---|---|---|---|
| 1 | 查询 | `tennis_slots` | 今/明两天东（33）、西（34）场地空闲与已订，含服务器对时 |
| 1 | 查询 | `tennis_status` | token 存活、会员卡余额、待付款/已付款订单、当前任务、定时器状态 |
| 1 | 查询 | `tennis_orders` | 订单列表（待付款/已付款/退款/失效） |
| 2 | 订阅 | `tennis_plan` | 派发 rush（定点抢）或 watch（捡漏）；含规则校验、订单查重、余额预估 |
| 2 | 订阅 | `tennis_fire` | 立即执行 rush（可 `now` 跳过对时、可 `dry` 只构造） |
| 2 | 订阅 | `tennis_watch_tick` | 手动推一轮捡漏探测 |
| 2 | 订阅 | `tennis_abort` | 置 `mission=none` 并解除排程（不取消已下订单） |
| 2 | 订阅 | `tennis_token` | 写入/探测 token（只写不打印；token 不能由插件自造） |
| 3 | 定时 | `tennis_schedule` | 查看/重建宿主定时器 |
| 3 | 定时 | （自动） | rush 每日 `fire_at` 对时开火、watch 120–180s 抖动轮询、token 探针 30min |

定时器挂在插件 effect 上：插件卸载即全部清理；插件重启按 `missions.json` 恢复排程。

## 页签（客户端）

客户端包导出 `inject = ['slots']`（宿主必须等 slots 就绪再调用 `apply`，缺了会导致注册抛错、入口不出现）。
左侧栏 `sidebar.panellist` 注册一行「网球订场」（id `dsh-plugin-tennis`，order 40，`label` 为取值函数，自绘网球图标）；
同一 id 在根作用域 `main` 键控槽注册主面板页面。页面为 React 函数组件，样式全部使用宿主主题 token
（`--dsw-alias-*`），不引 `@deepseek-ai/dsh-client-ui-primitives`、零第三方依赖。

页面分区：

| 分区 | 内容 |
|---|---|
| Hero | 服务器时钟（每秒走秒，与场馆对时）+ 4 个 KPI：今日可订 / 明日可订 / 会员卡余额 / 下次开抢倒计时 |
| 场地网格 | 今/明切换 · 行=时段（8:00–22:00 共 14 行）· 列=东/西；格内给价格 + 状态（可订 / 已订 / 临近 / 已过 / 任务中） |
| 选中动作条 | 三模式按钮：**立即预订**（现在有空位）、**监控捡漏**（已被订，开场前 N 分钟停止）、**预约开抢**（未来日期，开抢日蹲守） |
| 预约面板 | 日期多选 × **时段窗口**（16:00→19:00）× 每单时长 × **期望场次**（1–3）× 场地优先 × 抢票方向 × 开抢时刻；下方是**可手动排序的候选优先级列表**（↑↓ / 一键恢复自动排序） |
| 任务卡 | 当前任务摘要、rush/watch/token 三个定时器状态、立即开火 / 推一轮捡漏 / 中止、动作回显 |
| 订单列表 | 待付款 / 已付款分组，5 列表头可点击排序（升降序切换） |
| token | 状态与更新时间，密码框写入（只写不打印） |

### 三种订场模式（页签按钮 ↔ 后端语义）

| 模式 | 何时可点 | 后端行为 | 落地形态 |
|---|---|---|---|
| 立即预订 | 该格此刻空闲，且距开场 ≥ `bookLeadMin` | `POST action {action:'book'}` → `bookNow()`：现查一次场地，确认仍空闲才下单+支付 | 一次性动作，不排定时器 |
| 监控捡漏 | 该格已被订，且距开场 ≥ `bookLeadMin` | `POST plan {mode:'watch'}` → 每 120–180s 抖动轮询，出现退单即下单 | `missions.json` mission=watch |
| 预约开抢 | 未来日期（场馆未放场） | `POST plan {mode:'rush', fireAt, maxOrders}` → 每日 `fireAt` 蹲守；**只在目标开放日（D-1）真正开抢**；窗口内按优先级逐格尝试，抢够 `maxOrders` 场即停 | mission=rush，抢到/放弃后置 none |

### 预约：窗口 × 场次 × 优先级

一条预约 = **哪几天** × **哪个时间窗口** × **每单几小时** × **想要几场**。展开成 target 数组后，**数组顺序就是抢票优先级**（引擎 `findTarget` 按顺序找第一个全空闲的目标）：

```
窗口 16:00→19:00、每单 1h、期望 2 场、西优先、先抢晚的
→ 候选：11/29 18:00 西、11/29 18:00 东、11/29 17:00 西、11/29 17:00 东、11/29 16:00 西、11/29 16:00 东
         （期望 ≥2 场时每个时段按场地各一条 → 同一晚东/西两片各抢一场）
         （期望 =1 场时每个时段只一条，courts=[西,东] → 同一时段先试西、西没了自动试东）
```

- **抢票方向**：先抢早的 / 先抢晚的（长窗口只抢一场时决定先盯哪头）；
- **点选排队**（主力交互）：候选列表整行可点 —— 第 1 次点的是「第 1 选」、第 2 次点的是「第 2 选」，
  再点一次取消；抢场时引擎严格按这个顺序逐格尝试。已选行显示「第 N 选」徽标并高亮；
- **↑↓ 微调**：把当前可见顺序整体物化成 `order`（之后增删日期不会打乱已定的先后），「清空手选顺序」回到纯自动排序；
- **场次**：`maxOrders` 落到 `missions.json` 的 `watch.max_orders`，rush 一次开火内连续成单直到够数；`describeMission` 会显示「最多 N 单」。

### 时间判定（为什么 23:33 之后今天的场次点不动）

- 一律用**服务器时间**（`getNowTime`，页签每秒走秒）判断，不信本机时钟；
- 每个格子先算「开场时刻」：`now ≥ 开场` → **已过**（置灰划线，不可点）；`now > 开场 − bookLeadMin` → **临近**（琥珀色，不再接单）；否则才看空闲/已订；
- 今天全部过期 → 「今天已收场」紧凑块（不画 14 行空表）；明天接口还没排期 → 「明天还没放场」+ 一键排进预约；
- 后端同样二次校验：`bookNow()` 与 `POST action book` 都会用服务器时间挡「已开场 / 距开场不足 `bookLeadMin`」的下单。

页面进入时取一次数据，之后由右上角「刷新」按钮手动刷新（派发/开火/中止等动作后自动刷新一次）；数据全部走同源路由：

| 路由 | 用途 |
|---|---|
| `GET /api/dsh-plugin-tennis/overview` | token / 余额 / 今明场地 / 任务 / 定时器 / 订单聚合 |
| `POST /api/dsh-plugin-tennis/plan` | 派发（复用 `plan.ts` 的三重守卫） |
| `POST /api/dsh-plugin-tennis/action` | `book`（立即预订）/ `fire` / `tick` / `abort` / `refresh` / `token_check` |
| `POST /api/dsh-plugin-tennis/token` | 写入 JWT |

## 数据目录

`$DSH_HOME/data/dsh-plugin-tennis/`（可用 `dataDir` 覆盖）

| 文件 | 内容 |
|---|---|
| `token.txt` | JWT，0600，原子写；由真实微信客户端抓取后经 `tennis_token(action=set)` 写入。**必须是数据目录自己的普通文件**，不得是软链接到别的工具目录 |
| `samples.json` | 下单用户样本（`user_jsonObject`、`openId`），机器资产 |
| `missions.json` | 任务（用户接口） |
| `missions_state.json` | 成单数等运行状态 |
| `engine.log` | 运行日志（超 1MB 截断尾部 200KB） |

## 构建与验证

```bash
npm run build                 # 宿主 tsc → lib/，客户端 tsc → lib/client.js 并包成宿主 loader 格式
npm run smoke                 # 9 工具注册 + 对时 + token + 真实场地（只读）
npm run smoke:client          # 客户端包：loader id / 注册声明 / SSR 渲染 + 生成离线预览页
npm run smoke:routes          # 路由形状守卫：4 条 /api 路由都在、都声明了 requestBody
npm run smoke:plan            # 派发守卫 + 多单 rush：未来日期/watch 拒绝、已开场拒单、期望2场时东/西各一场后即停
```

`npm run smoke:client` 会把 5 种界面状态（可订 / 收场 / 未放场 / 抢光 / 全过期）用 mock 数据渲染成
`preview/index.html`（已被 .gitignore 忽略），可直接用浏览器打开看观感，无需宿主与登录态；加 `--no-preview` 只跑断言。
截图：`google-chrome --headless=new --no-sandbox --hide-scrollbars --window-size=1150,9000 \
  --screenshot=/tmp/tn.png "file://$PWD/preview/index.html"`。

构建需要 `typescript`、`@types/react`、`react`、`react-dom`（devDependencies，仅构建与冒烟用）。

`scripts/smoke.mjs` 默认读插件自己的数据目录（`$DSH_HOME/data/dsh-plugin-tennis`，可用参数或 `TENNIS_DATA_DIR` 覆盖），只读不写；不引用任何外部工具目录。

## 故障排查

### 页签报「读取失败：Unexpected end of JSON input」

这是**宿主 side 的空 body**，不是 JSON 解析器的错。链路：

1. 页签 `fetch('/api/dsh-plugin-tennis/overview')`；
2. 宿主 `dsh-client-connection` 的 `bridge()` 依据路由的 `requestBody` 选分支：
   - `requestBody: 'buffered'` → 无 body 组 Request，正常拿到响应；
   - 未声明（`undefined`）→ 落到 streaming 分支，用 `GET` + 流式 body 组 `Request`，
     直接抛 `TypeError: Request with GET/HEAD method cannot have body`；
3. 宿主回 `400` + **空 body**；
4. 客户端 `res.json()` 对空字符串抛 `Unexpected end of JSON input`。

所以**每条路由（GET 也一样）都必须显式声明 `requestBody: 'buffered'`**，`npm run smoke:routes` 就是这条守卫。
排查顺序：先 `curl` 带宿主 cookie 打 `/api/dsh-plugin-tennis/overview` 看状态码 ——
`400 + 空 body` 即本坑；`404 not found` 才是路由没注册（看 `connection` 服务）。

### token 是软链接 / 依赖别的目录

`token.txt` 过去软链到 `/opt/tools/tennis-booking/token.txt`（Python 那套工具，**已随 2026-12-08 清理整体删除**）。
现在插件启动时会**自愈**：发现软链接就把目标内容抄成本数据目录的普通文件（0600）并删掉链接，同时打一行 `console.warn`；
`tennis_status` 的 `token.symlink` 恒为 `false` 才算收敛。插件不读、不写插件目录之外的任何路径。

### 启动日志报 `Cannot find package '@deepseek-ai/schemastery'`（本插件未激活）

logs 形如 `dsh: warning: 1 entry did not activate` + `dsh-plugin-tennis: failed to import: ERR_MODULE_NOT_FOUND ... imported from .../lib/config.js`。

原因：本仓库是以 `link:` 方式装进 profile 的，`node_modules/@deepseek-ai/*` 全是**指向 dsh 安装目录的软链**。
dsh 换过安装路径后（旧安装目录被清掉，现在装在 `/opt/dsh-runtime/node/...`），
这些软链全断，宿主解析 `@deepseek-ai/schemastery` 时落到本地断链上，于是整个 entry 加载失败。

修法两层，缺一不可（2026-12-08 已做）：

1. **peer 声明**（治本，与安装路径无关）：`package.json` 的 `peerDependencies` 要列出运行时用到的宿主包
   —— `@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`。宿主 loader 对 linked 插件的规则是：
   包名出现在插件 `peerDependencies` 里且宿主/安装层有这个包 → 拦截并路由到宿主自己的副本；
   否则回退到插件本地 `node_modules`。
2. **本地软链重指**（仅供 `tsc` / `npm run smoke`）：全部指到当前安装
   `/opt/dsh-runtime/node/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/<pkg>`。

自检：

```bash
readlink -f node_modules/@deepseek-ai/schemastery      # 必须落到 /opt/dsh-runtime/...
node -e "import('@deepseek-ai/schemastery').then(()=>console.log('ok'))"
node -e "import('./lib/index.js').then(()=>console.log('ok'))"
```

重启 `dsh-web` 后日志里不再有 `1 entry did not activate` 即收敛。注意 `cordis` / `dsh-util-values`
在源码里只是 `import type`，编译后被擦除，不需要运行时解析（但仍为 `tsc` 保留软链）。

## 关键约束

- **token 不能自造**：`/wxMiniPro/openApi/login` 强校验微信 `code2session`，必须有真实微信客户端（PC 微信开一次「江南体育中心」小程序抓包）。
- 场馆只开放今/明两天；晚场 2 小时起点非 18:00/20:00 属 UI 限制，API 接受，插件只软提示。
- JWT 的 `exp` 服务端不校验，但会话会死；失效表现为 HTTP 500 + 「Token失效」。
- 自动支付失败即订单进入 3 分钟付款窗口，必须有人接手 —— 插件会以事件日志（可选 webhook）报出。

## 未做（待定）

- 设置页可视化（当前配置改 `cordis.patch.yml`）
- 与旧 Python 引擎的逻辑合并（旧引擎已于 2026-12-08 整体退役删除）
- 两边同时 arm 同一目标会双下单：派发只在瞬间查重，挡不住并发开火
