# 更新日志 / Changelog
**0.6.13** —— peer 范围补上 DSH 0.4.1（`0.4.1-alpha.1` 及后续 rc）。

- `peerDependencies` 的 `dsh-session` / `dsh-settings` 末尾追加 `^0.4.0-alpha.1 || ^0.4.1-alpha.1`。
- `compatibility.dshReleases` 同步加 `0.4.1-alpha.1: compatible`（展示用）。
- 功能代码无改动（0.4.1-alpha.1 上补丁写入、编辑、重跑及宿主日志校验已实测通过）。
## 中文

**0.6.12** —— 适配 DSH 0.4.0-rc.1。

- `peerDependencies` 的 `dsh-session` / `dsh-settings` 范围补上 `^0.4.0-rc.1`，独立安装不再被兼容门禁拒绝。
- 测试与校验工具改用 rc.1 的 `Session.fromData` / `ArraySessionData`，同时保留旧宿主 `Session.create` 回退。

**0.6.11** —— 修复日志校验与长会话编辑路径，补强宿主验证覆盖。

- 共享宿主校验和安全提交路径，拒绝损坏、过期或未确认的写入。
- 补充 Electron 宿主校验回归测试。

**0.6.10** —— 长 session id 不再被拒。

- **截断问题**：`SESSION_ID_RE` 把 session id 限制在 128 字符以内
  (`/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`)。这个上限**没有任何依据** —— 它既不是宿主的
  规则，也不是文件系统的规则。
- 宿主的 `SessionId` 是 **unvalidated branded string**（`z.string().min(1)` 级别，无上界），
  真正让它变成安全路径的是持久化层的 `encodeSegment`：字符集 `[A-Za-z0-9._-]`，其余
  逐字符转义，`.` / `..` 单独处理。**插件的守卫本该只镜像这个字符集。**
- 于是 `@ggboy123/dsh-paper-reader` 生成的 id（`dpr-<base64url payload>-1`，实测 150–250
  字符）在删除/编辑/重跑时全部返回 400 `invalid session id`。
- **改成 254**：`encodeSegment` 对这些字符不做展开（长度不变），而 255 是 NTFS / APFS /
  ext4 的单个路径组件上限，留 1 个字符余量。
- 字符集不变，所以 `a/b`、`..`、`../etc`、`.hidden`、含空格的 id 仍然被拒。

286 pass / 0 fail。

**0.6.9** —— 记录 0.3.0-rc.2 的验证结果（由 @iamcuteclaw 的 PR #5 触发）。

有人在 PR #5 里提出把 `peerDependencies` 的范围再补上 `^0.3.0-rc.2`，理由是「rc.2 不被 manifest 命名」。查下来那个前提**不成立**：

`^0.3.0-rc.1` 在 semver 里是 `>=0.3.0-rc.1 <0.4.0`，而且因为范围本身带 prerelease，它接受**同一个 0.3.0 tuple 下的所有 prerelease**。实测：

```
满足   0.3.0-rc.2  vs ^0.3.0-rc.1
满足   0.3.0-rc.3  vs ^0.3.0-rc.1
满足   0.3.0       vs ^0.3.0-rc.1
不满足 0.4.0       vs ^0.3.0-rc.1
```

并且在 `dsh-session@0.3.0-rc.2` + `dsh-settings@0.3.0-rc.2` 的环境里实装：

```
npm install dsh-edit-turn@0.6.8     # 不加任何 flag
added 5 packages, and audited 43 packages in 2s
```

零 peer 报错。所以**范围不动**（多写一段冗余的 alternation 只会让后来的人困惑）。

但那份 PR 里的审计是**有价值的**，顺手核实了三条并记在这里：

- `evaluatePluginCompatibility` 在 `engines.dsh` 存在时**直接忽略 `peerDependencies`**（`unmetRequirements` 里先看 `engines.dsh`，只有它缺席才看 peer）。所以本插件运行时能不能加载，只看 `engines.dsh: >=0.1.6-alpha.2`，与 peer 范围无关；peer 只影响 `npm install` 的解析。
- `dsh.compatibility.dshReleases` **没有任何 DSH 包读取** —— 本仓库里它是给人看的元数据。
- 0.3.0-rc.2 与本插件用到的每个 API 之间没有破坏性差异，`appendPluginRecord` 仍在 `@deepseek-ai/dsh-session-store`。

`compatibility.dshReleases` 补一条 `0.3.0-rc.2: compatible`，只是让版本表读起来完整。

**0.6.8** —— 补上 0.3.0 的 peer 范围。

`peerDependencies` 里写的是 `@deepseek-ai/dsh-session@^0.2.0-rc.1 || ^0.2.1-rc.2`。
`^` 在 0.x 上等于 `<0.3.0`，于是 **0.3.0-rc.1 的宿主里装这个插件，peer 解析直接失败**
（npm 会要 `--legacy-peer-deps` 才装得下去）。`dsh-settings` 同理。

两个范围都补上 `|| ^0.3.0-rc.1`。功能本身 0.6.7 已经能用，这条是让安装不生事。

**0.6.7** —— 适配 DSH 0.3.0-rc.1（issue #4）。

- **根因**：0.3.0-rc.1 把 `Session` 类和 `appendPluginRecord` 一起从
  `@deepseek-ai/dsh-session` 搬到了 `@deepseek-ai/dsh-session-store`。
  `dsh-session` 现在只剩格式层的小工具（27 个导出：`adoptSessionEvent` /
  `deriveEventMessage` / `validateSurfaceMetadata` / `decodeSeqRanges` …），
  **没有 `appendPluginRecord`、没有 `Session`、没有 `foldSurface`**。
  插件拿不到写入器，于是回复编辑**静默退回 replay 路径** —— 功能还在，但每次改
  回复都要遮蔽整段再重放后续轮次，重且留痕。
- **改法**：分两步解析写入器。先从老位置（`dsh-session` 的静态导出）取，
  取不到再**动态** import 新包。
  **为什么必须动态**：`@deepseek-ai/dsh-session-store` 最早只到 `0.2.3-alpha.4`
  （2026-12 才建出来），而本插件声明支持到 `0.1.6-alpha.2`。在顶层静态 import
  那个包，老宿主的模块会直接加载失败、整个插件连带别的功能一起挂掉。
- 投影注册与「能不能写插件记录」拆成两件事：投影只依赖 `sessions` 服务，先注册；
  写入器拿到后异步把 patch 路径打开。**两者缺一不可**：没有投影，写进去的 patch
  记录没人折叠，界面不会变 —— 所以异步补齐也在「投影已注册」的前提下才做。
- `/state` 的 `capabilities.pluginRecords` 现在报告真实解析结果，而不是老包上是否
  有这个函数。
- `compatibility.dshReleases` 增加 `0.3.0-rc.1`。

**验证的边界**：286 个既有用例全绿（老路径没有改坏）。新路径**没有**在真实的
0.3.0 宿主上端到端跑过 —— 只在隔离环境里确认了「0.3.0 的 `dsh-session` 没有
`appendPluginRecord`、`dsh-session-store` 有」，并用同构的解析器跑通「同步拿不到 →
异步补上」。

**0.6.6** —— 注释里的本机实测痕迹清理。

压缩内核的注释里有 42 处「实测」，其中夹着具体会话的 UUID 前 8 位、事件条数、
seq 号（例如某个会话有多少个窗口、哪条事件在哪个 seq）。这些是调试时留下的记录，
写下来是为了说明「为什么这段代码非这么写不可」，但带上具体编号之后，它就变成
了只在这一台机器上有意义的数据，跟着包发出去没有用处。

改法：保留每一条判断的**理由**，把「哪份会话、多大、哪个 seq」换成不带指代的
说法（「有的会话」「多份会话都撞过」「数万条裁到数千条」）。**没有删掉任何一条
教训** —— 每段注释仍在解释对应的代码为什么存在。

同步到三个副本：`dsh-log-trim`、`dsh-as-aistudio`、`dsh-memory-index`。

**0.6.5** —— 压缩内核：`image/offload` 的 targets 与改写记录不再悬空。

- 问题一：`remapSeqFields` 只认 `/Seq$/`、`/Seqs$/`、`/Range$/` 和三个具名字段。
  `image/offload` 的 `data.targets[].seq` 是小写 `seq`，三条规则都够不着 ——
  **重编之后 target 仍停在旧编号**，宿主逐条校验时报
  `image/offload: target seq N is not a current surface node`。
  现在逐项重编：映射不到的项丢掉，全丢则整条 offload 一起丢（它只是投影记账）。
- 问题二：`image/offload` 不在 `RELATIONSHIP_TYPES` 里，`renumber` 于是把它归进
  `head`、搬到整份日志最前。那一刻节点栈还是空的，`pruneOffloadTargets` 把它的
  每一项都判成「已失效」，**整条记录连同 target 集体消失**。现在它留在原位。
  两处缺一不可：只修 remap，记录仍会被搬到最前并判死；只修位置，target 仍是旧编号。
- 问题三：`plugin:dsh-edit-turn/patch` 的 `data.targets[].seq` 是同一个盲点，也补上了。
  它与 offload 的区别在"全丢"：offload 全丢就丢整条，patch 记录**不能整条丢**
  （校验器要求 targets 非空，丢一份改写记录比留一条空记录更糟）。
- 兜底分支（`tryFinish` 的「先 prune 再 renumber」）因此也不再需要改：remap 修好之后，
  prune 在旧空间认得出活着的 target，renumber 再把它们一起前移，与正常路径结果一致。

新增 5 条回归测试，覆盖三种情形（编号前移后仍跟随、悬空项被丢掉、全丢时两类记录的差别）。

**0.6.4** —— 宿主不再被 `/state` 的重复解码拖垮。

- `/state` 先问宿主要内存快照（`session.snapshotEvents()`），只有冷会话才走
  `readSession`（那条路会把整份日志重新解码并逐条深冻结，20MB 的日志要数秒）。
- 派生结果按**事件数组引用**缓存：日志没动就直接返回上次的 payload，一次计算都不做。
  （不用「事件数 + 末 seq」做键 —— 那个会撞，不同会话可能拿到同一份结果。）
- `live` / `busy` / `capabilities` 这些读宿主当下状态的字段**不进缓存**，每次现算。
- 同一会话的并发请求单飞，不做各算各的。
- 前端 `document.hidden` 时跳过刷新。

**0.6.2** —— 带附件的提示词编辑不再被拆成两段（issue #3）。

- 有附件时，正文偏移只用 chips 的高度；此前沿用了「正文在原气泡里的位置」（图片在文字上方时是几百像素），正文被推到框底，整框看起来分成两块、添加文件的按钮也跟着跳。
- 实测：`textarea.top` 261px → 51px，编辑框高 377px → 190px，正文紧贴 chips。

**0.6.1** —— 回复编辑找回正文。

- 助手行的「编辑这条回答」打开时先按需取正文（`/reply`），不再打开成空框 + 占位符、也没有块选择；带多块时正文/思维链都能切。
- 保存后的重绘修好：`/state` 的补丁现在自带原文（`original`），浏览器端据此匹配；拿不到时按「同一行 + 正文容器」兜底定位——改成 2 就立刻显示 2，不用刷新。

**0.6.0** —— 动作入口与尺寸的一轮整理。

- 动作图标改为 `calc(16px + var(--dsh-content-font-delta))`，按钮随字号放大（`28px + delta`），不再被 28px 固定框挤成 16px。
- 助手行按钮先渲染、状态未到时置灰，不再等 `/state` 才出现。
- 原地编辑底栏改为透明底色，上下不再有色差；底栏按钮与图标随字号放大。
- 拖拽文件进编辑框后阻止冒泡并补发 `dragend`，文件只进编辑框、宿主遮罩正常收起。

**0.5.24** —— 深色皮肤下「黑底黑字」：编辑器前景色改按面板亮度决定。

- 之前文字颜色直接取 `var(--dsw-alias-label-primary, #0f1524)`：皮肤若只覆盖了表面色、没覆盖
  label-primary（或把它定义在别的作用域），前景就落到近黑，而面板是深色的——整个编辑区看起来
  像一块黑板（issue #3 的截图）。
- 现在按面板实际亮度算对比度：对比不足 0.24 时自己配一套前景色（深底浅字 / 浅底深字），
  对比足够才沿用主题。`--dshet-ink-dim` / `--dshet-ink-soft` 同步处理。

**0.5.23** —— 前缀清理失败降级为跳过（供 dsh-log-trim 0.7.7 同步）。

**0.5.22** —— 导出 `dropShadowedPrefix`（供 dsh-log-trim 0.7.6 的扫描试算使用）。

**0.5.21** —— 裁剪内核丢被 checkpoint 遮蔽的前缀（供 dsh-log-trim 0.7.5 同步）。

- 保留区改成「连续尾巴 + 系统提示词/设置」；compaction 组、`session/*`、`agent/inbox/spliced` 结构事件保留。
- 过不了宿主校验时自动退回旧做法。

**0.5.20** —— 裁剪内核处理迟到的 tool/result（供 dsh-log-trim 0.7.3 同步）。

- 新增 `repairLateToolResults()`：把落在 step 之外的工具结果挪回原位，丢弃调用已被裁掉的孤儿结果；`stageTrim` 在重编号后调用并在有改动时再编号一次。

**0.5.19** —— 裁剪内核保留目标事件（供 dsh-log-trim 0.7.1 同步）。

- `KEEP_ALWAYS` 增加 `goal/`：窗口裁剪不再丢掉被覆盖的 `goal/change`。
- `renumber()` 把 `goal/change` 留在原位（不再搬到日志最前面，否则目标轮次成孤儿）。
- 新增 `assertNoGoalEventsDropped()`，`stageTrim()` 在写盘前守卫：会删目标事件就放弃这次写入。

**0.5.18** —— 补测：`stageTrim` / `commitTrim` 改异步后，两条用例补上 `await`（0.5.17 里它们会因为异步落盘未完成而误报）。

**0.5.17** —— 裁剪内核改异步（供 dsh-log-trim 0.7.0 的 worker 扫描复用）。

- `tools/compact-session.mjs`：新增 `readLogAsync` / `encodeLogAsync`（分片让出事件循环），
  `stageTrim` / `commitTrim` 改异步；`keepLastWindows` 去掉 O(n²) 与多余的 `structuredClone`。
- 与 log-trim 的 vendor 副本逐字一致（`npm run sync:vendor` 可复现）。

**0.5.16** —— 设置卡片只挂在包自己的页面上。

- 去掉 `plugins.row.config` 注册：不再给行加「配置」按钮，编辑设置只出现在 `#/panel/plugins/dsh-edit-turn`。
- 同一张卡、同一个组件，只有一个入口。

**0.5.15** —— 设置卡片同时出现在包自己的页面上。

- 新增 `plugins.bundle.config` 注册（key 是裸包名）：`#/panel/plugins/dsh-edit-turn` 直接能看到编辑设置，不再只能从 `…/dsh-edit-turn/dsh-edit-turn` 那一层进去。
- 与 `plugins.row.config` 注册的是同一个组件，设置只有一份来源。

**0.5.14** —— 裁剪器与 `dsh-log-trim` 同步；清空流式回放时不再丢信息。

- `tools/compact-session.mjs`：内容级闸门（裁完按重编号后的可见内容逐条比对，不一致就不裁）、切点回退到整轮起点、`commitTrim` 先复制备份再替换。
- 新增 `stripOldStreams`：清空旧回合的 `assistant/message.data.stream`（与正文逐块重复）；缺 `data.usage` 或正文含图片/文件的行不动——宿主有两条回退路径会读它（图片查找、用量兜底）。
- 该文件不进 npm 包（`files` 只含 `lib/`），所以这次发布只有版本号变化。

**0.5.13** —— 打开着的会话不再重新解码整份日志（性能）。
