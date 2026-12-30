# Changelog

- #57 fix(dispatch): 复用已有绿灯额度，逐张复查并等待回执，取消普通派单的单张限速和额外静默门槛。
- #56 fix(dispatch): 有余量的自动调度在刚重新开放或即将积满额度时等一次既定探测，飞书忙、人工操作和关停仍然优先。
- #55 fix(dispatch): Gateway 短暂检查空闲时立即停止本轮，只有同一进程撤销准备并取得新探测后才延续健康计时。同一会话连续补充的消息逐条复核，跨会话和交接期间继续停派。
- #54 fix(dispatch): 对照飞书释放通道、分发终态与入口领取凭证。仅有一条已确认排入同会话的补充消息时，经过安静期和连续健康检查后每 30 秒最多新派一张。新到消息、交接和信号失效仍会暂停派单。
- #53 perf(dispatch): 取消按卡龄占用的预热位。按实际启动频率、Gateway、主机、Agent DB 和飞书入口状态控制派单，连接就绪后发出请求前再次复查，保护跨项目额度和重启恢复。
- #52 perf(dispatch): 调度只展开活跃项目、子流程和仍在收尾的运行。看板后台刷新不再自行续期，只给返回的卡片补链接和人工接管记录。
- #44 feat(model): 夜班可以单独设置 Agent 会话的模型（`nightshiftctl model` 设夜班默认，`nightshiftctl projects model <id>` 设单个项目，项目优先；都不设时跟随 V 的默认模型，派卡请求不变）。派卡前用 Gateway 原生 `sessions.patch` 把模型钉在卡片会话上，唤醒、重试、重启恢复都沿用；Gateway 的 `modelSelectionScope` 不是 session 时拒绝设置，避免改掉 V 的默认模型。看板 ⋯ 菜单显示当前模型。11/12 14:54 上 V，Gateway 进程未变；上线时未设置任何模型。
- #42 fix(deploy): 夜班改用 Gateway 自己跑的 core OpenClaw（`NIGHTSHIFT_OPENCLAW_ENTRY`），部署时撤掉把入口指向旧 `/opt/openclaw-2026.9.1-v` 的主机 drop-in `91-openclaw91.conf`（备份可回滚）；配合 platform #586，发飞书通知的 `message send` 不再整库复制状态库、超时后留下 0.6 GB 副本。11/09 21:19 上 V，Gateway 进程未变。
- #41 fix(runtime): 卡片还在跑时，转录最后一条是 `stop` 也先问 Gateway 这个 run 是否结束；/vds（Codex）把工具之间的过程话写成 `stop`，之前会被当成回合结束、判缺交接物并 block（11/09 切 /vds 后 3 张：BH-PT-40、一个 plan-route、一张 publish）。
- #40 perf(board): 已交付、搁置的项目改为发服务器算好的汇总，点开项目才取明细；「已交付」响应在 V 上从 13 MB（gzip 2.5 MB）降到 0.51 MB（gzip 50 KB），手机上不再先显示 0/162；Live Board「全部」只列未完成、今天完成和最近 200 张已完成卡，其余计数。
- #39 fix(cards): 父卡依赖链接满 50 个时，子卡去掉这张父卡再建（记在 unlinkedParents），不再每轮被拒；80 条的项目不再卡在第 50 条，被拒后也不再触发约 14,700 张卡的恢复读取。
- #38 feat(cli): 看板能做的操作都有了命令，V 不再需要 curl、sqlite3 或手改文件。新增 `workflows retire|restore|source`（退役后不在列表、不能新建项目，有未完成项目或被调用时拒绝；同版本号换内容发布改为报错并提示升版本）、`projects skip-item|dispatch|retry-dispatch|tick|handoff|deliverables|artifact`、`cards get|takeover|human-complete|approve-all`、`nightshiftctl help`；`projects monitor` 与卡片决定只读本项目或这张卡（原来每次读整板约 250 MB）。
- #37 fix(delivery): 播放及全屏按视频原比例完整显示，不再把竖屏画面裁成横条；预览封面布局不变。
- #36 fix(dispatch): 红灯每个冷却时长（60 s）最多把并发上限减半一次，按距上次减半计时；之前 5 s 一次探测会让 30 s 压力把上限从 18 砍到 1。
- #35 feat(board): 「需要你」超过 3 件时其余收进「还有 N 件，展开」；手机上「只看」筛选标签压成一行、长名字省略。
- #34 perf(board): 打开时先请求数据、先画本机上次的内容；overview 按输入变化缓存并提前构建；卡片刷新只给读到的卡算指纹（原来每次哈希整个 191 MB 缓存，卡主线程 1.4 s）；新增 Server-Timing 和 client.load 打开耗时上报。
- #31 fix(dispatch): 主机采样间隔放宽到 120 s，「仅预热」只扣本次启动额度、不减半并发也不进冷却；预热同时碰上写锁红灯仍按红灯处理。
- #32 perf(board): 审计日志与付费操作按项目建索引，call 摘要每个项目只读一次恢复授权，overview 只为当前页签加载条目；看板 CPU 不再持续 100%，overview 23 s → 0.8 s。
- #29 fix(recovery): 已知失败可显式授予绑定恢复卡/请求的一次性追加许可，保留失败计数与根上限；补齐子执行 limits，并修复根项目子决定汇总、通知深链和抽屉操作入口；循环记录收进按需详情，主卡恢复简洁进度布局。
- #28 fix(runtime): 显式终态尝试回执保留真实失败账本，支持业务验证及同卡恢复。

最新的在上面。2026-10-02 之前的记录在 `vegekyd-sys/v-openclaw-platform` 的 CHANGELOG.md。

- #27 feat(workflows): 已发布 Workflow 可通过 call 复用，repeat 按结果有界循环；复用 Runtime/Workboard/审批与账本，持久化轮次、隔离操作身份、共享并发与操作额度，保留旧回执与成功条目；V 沿用 retry/get/monitor，提供声明、示例和验收说明。
- #26 fix(dashboard): overview 由服务端安全投影通用条件分支事实，阶段栏与任务汇总一致；保留历史阶段，不透传条件输入或重新启用未选分支。
- #24 fix(recovery): V 可跨会话用 cards resume 恢复已有任务，不依赖人工按钮或决策请求；项目级失败外部阶段支持受控新操作修订，保留上游结果与旧账本，重复恢复不叠加、未知结果须回读；仅复用已有 retry 入口（移除新增 resume），保留历史操作键及 Agent-first 调用能力。
- #23 fix(engine): 卡片标题按 Workboard 的 180 字上限自动截短（完整标题留在条目里），写清单的阶段完成时按导入同一套规则检查、不合规退回同一个 agent；空清单不再误报「没有数组」（10-23 上线后 DL-1022-21 下一轮即建卡）
- #22 fix(storage): 成片只和交付页 manifest 里的链接比对，交付后重做过的成片保留（修复 #21 验证时误删 DL-1012-01 的 5 条，已逐字节恢复）
- #21 fix(storage): 成片清理能读 deliver-page agent 写的各种 link-resolution 格式（之前 21 个项目报错、一条没清），单次扫描到 500 个项目
- #20 feat(storage): 每日存储清理新增删除 V 上已交付成片的备份（项目完成满 7 天，CDN 同一链接 HEAD 返回 200 且长度一致才删，硬链接一起删）；`NIGHTSHIFT_RETENTION_FINALS_DAYS=0` 关闭
- #19 feat(projects): 还没开工的项目可以换到同一 Workflow 的新版本（`nightshiftctl projects workflow <id> latest`），排队中的卡原地重写；10-22 已把 DL-1021-09..21 从 1.0.1 换到星擎夜班 1.0.3
- #18 fix(brief): 卡片可以读 agent 的 memory，但不再写（daily memory 里 55–90% 是卡片流水）
- #17 fix(scheduler): 导入失败的 content-items 清单每轮仍重试，但同一内容同一错误只记一条审计事件（V 上两个坏清单一周写了 16,920 条）
- #16 feat(dispatch): 记录「有卡在排队时是哪道刹车拦着」的时间（`/api/health` 的 `dispatchHolds`，journal 每 15 分钟一行 `dispatch.holds`）；warmup 不设时按 Gateway Worker 池推导（每 5 个 Worker 1 张，至少 3 张）
- #15 feat(scheduler): 板子空闲（没有项目在自己份额内排队）时，单个项目可临时跑到 8 张卡；有项目排队就停止借出；`perInstance: 1` 和手动设过上限的项目不放大
- #14 fix(dashboard): 项目卡的时间分开显示排队和干活：没开工显示「提交 · 排队中」，开工后从第一张卡真正开始算「已进行」并另写排队时长，已交付的用时只算干活时间
- #13 perf(delivery): 大视频按四路分段下载，校验范围、版本和长度；不支持时回退完整下载，保持原画质
- #12 fix(scheduler): 正常轮次不再从 action ledger 重新读入已完成卡；保留审批、所有 blocked 恢复和完整 repair，不降低夜班并发或派工速率
- #11 feat(storage): 已完成 14 天的项目每天 05:00 自动删除中间媒体（保留成片、handoff/交付清单引用的文件和所有记录，硬链接副本不删），每个项目留清理台账；10/14 上线首轮清掉 61 个项目 14612 个文件、数据盘 82%→73%
- #9 feat(dashboard): Workflow 页默认显示「在产总览」：所有在产的线一屏看全（每条线的状态和在产项目、汇总的需要你），点线进入原来的泳道，点项目直达
- #8 fix(brief): 付费外部调用超过 60 分钟没结果就停下交给夜班处理，不再一等几个小时；服务方要求确认 brief 已定的方案时直接在同一项目确认
- #7 fix(dashboard): 被新尝试取代的旧卡不再显示成「自愈中」、不占进度，projects monitor 也不再算作 blocked（DL-1009-02 已交付却显示 19/24、自愈中 5）
- #6 fix(needs-you): 夜班重启后，已开着的「需要你」请求能正常改写成新文案（#4 上线后 V 上 4 条没改写）；自动处理次数用完的停卡当轮就开请求，不再多等一轮巡检（约 5 分钟）
- #4 fix(needs-you): 「需要你」只推人能做的事，卡片第一行写要你做什么；agent 没要求人做事的停卡由系统自己接着做（每条每步最多 2 次，最多自动多付 1 次钱）；按钮统一为「继续 / 这条不做了 / 暂停项目」
- #5 feat(notifications): 完成卡片可以带 Workflow 声明的链接（交付网页）
- #1 fix(nightshiftctl): 不再在 stderr 打印 SQLite ExperimentalWarning，解析输出不用再加 2>/dev/null
- 2026-10-02 从 v-openclaw-platform 拆出为独立仓库；新增 `docs/change-flow.md`、`scripts/ship.sh`、`scripts/manage-nightshift-vlab.sh`
