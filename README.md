# dsh-session-team

[![CI](https://github.com/Ronnie-Young/dsh-session-team/actions/workflows/ci.yml/badge.svg)](https://github.com/Ronnie-Young/dsh-session-team/actions/workflows/ci.yml)

**在 DeepSeek Harness 里按项目组织 agent 团队：一个 Lead 派活、成员各自在自己的会话里干活，汇报按阶段排队，只在 Lead 空闲时成批送达。**

DSH 自带的 `subagent` / Team 任务板是“当前会话的子代理”。这个插件做的是另一件事：
把**侧栏里独立存在的会话**组织成一支支项目团队，每个团队有自己的 Lead、成员、模型、派活台账和汇报队列，
并且允许插件**从零新建**这些会话——一条任务上的团队可以在面板里一次配好。

- **多项目团队**：`teams.json` 存多支团队；面板分「项目团队列表」→「团队详情」两层，像侧栏的工作区列表一样切换；
- **建队/加人**：从零新建团队（Lead/成员会话 + 模型 + 思考强度 + Agent 模式一次配好）、在已有团队里「＋ 添加角色」新建智能体角色（等价于新建 session），或把已有会话加入团队；
- **优先级可拖动排序**：成员列表支持拖动排序（也能 ↑/↓ 微调），排序结果写回「优先级」；
- **语义配色（0.1.2）**：品牌蓝（选中/主按钮/未读）、成功绿（运行/完成）、琥珀（待恢复/待处理）、危险红（错误/删除），全部从 DSH 主题 token 派生，深浅色自动适配；
- **界面重做（0.1.1）**：顶栏与会话头收敛为「主按钮 + ⋯ 菜单」，右侧任务/汇报面板可收起，消息按用户/系统/工具分型显示；
- **项目工作台（0.1.0）**：三栏布局——左侧角色栏、中间对话区（历史 + 实时流式输出 + 发消息/插话/中断）、右侧任务/汇报/通知/派活；
  在面板里就能完成查看、对话、派活和恢复，不必再去左侧会话列表切换；
- **详情页每个按钮都有悬停解释**（投递汇报 / Lead 团队说明 / 会话归入分组 / 加入已有会话 / 删除团队），副标题展示未完成任务、待读汇报、待通知等计数；
- **右侧角色对话抽屉**：点成员行「对话」按钮，从右向左滑出抽屉观察该角色最近对话与状态，顶部切换角色，
  不用在左侧会话列表来回切；派活对象也支持选 Lead（管理）；
- **新会话自动归入项目分组**：插件创建/加入的会话会挂到团队目录对应的 workspace，不再落到「未分组」；
  已有成员可用团队详情的「归入项目分组」一次性补齐；
- **大任务下的长列表优化**：任务与汇报默认只看「未完成 / 未读」，可切换「全部」、分页展开、正文折叠、卡片折叠，
  列表限高滚动，长任务不再把页面撑得很长；
- **成员变动自动通知 Lead**：加人/移除/改角色/换 Lead 时，把最新名单（含每位成员的角色与优先级）自动发给 Lead，
  Lead 忙就先排队，空闲后自动送达；也可以点「立即投递」；
- **每个角色单独换模型**：读当前可路由的模型目录，选 provider / 模型 / 推理强度；只写该会话的 `model/selection`，不改全局默认，下一回合生效；
- **有顺序的汇报**：按「阶段 → 先后」排队，Lead 在跑时只排队，空闲时合并成一条摘要投递；Lead 也能主动 `team_collect`；
- **派活台账与中断恢复**：每次派活落盘；DSH 被强退/重启后，面板「任务与恢复」标出停在半道的任务，一键发「先汇报实际进度、再从断点继续」，`done` 汇报自动关单。

## 安装

需要先装好 DeepSeek Harness（桌面版或 CLI）。装完**刷新页面**，侧栏出现「项目团队」图标就成功了。

| 方式 | target | 说明 |
| --- | --- | --- |
| **插件市场**（发现页） | 先在「发现 → 管理索引源」添加 `https://ronnie-young.github.io/dsh-plugins-market/index.json`，再在市场里搜索 `session-team` 安装 | 收录在 [dsh-plugins-market](https://github.com/Ronnie-Young/dsh-plugins-market) |
| **GitHub 源**（免 clone） | `github:Ronnie-Young/dsh-session-team#v0.3.1` | pnpm 直接拉取 |
| **Release 压缩包** | `https://github.com/Ronnie-Young/dsh-session-team/releases/download/v0.3.1/dsh-session-team-0.3.1.tgz` | 从 GitHub Release 直链安装 |
| 本地目录（开发/排错） | `/你的路径/dsh-session-team` | 先 `git clone` |

> 安装会申请 danger-full-access 权限，按提示批准。版本号在面板底部显示（`dsh-session-team v0.3.1`）。

## 用法

1. 侧栏点「项目团队」图标 → **团队列表**；
2. 「新建项目团队」：填工作目录（绝对路径，输入框带工作区路径下拉提示）、团队名，逐行填成员名 / 角色 / 阶段 / 模型，勾一个 Lead → 创建；插件会新建会话、设模型、把标题改成 `团队名 · 成员名`；
3. 点进团队 → **团队详情**：成员状态/模型、改角色与模型、设 Lead、成员卡片左下「**＋ 添加角色**」新建智能体角色（=新建 session，可一次加多行、逐行选模型与 Agent 模式）、从已有会话加入、给成员派活、任务与恢复、汇报；
4. Lead 工具：`team_roster`（看全员状态）、`team_dispatch`（派活，返回任务编号）、`team_collect`（读待处理汇报，或按 `ids` 回取完整原文）、`team_models`（列/换模型）、`team_recover`（恢复被中断的任务）、`team_accept` / `team_reject`（验收或打回，支持按成员批量）、`team_doc`（文档角色：领工单、登记更新）、`team_context`（读团队约定）、`team_summary`（按小时窗口生成摘要）；普通成员工具：`team_report`（结构化汇报）。

### 团队约定与自动验证（0.3 起）

- 团队可配置约定 `context`（目录、构建/测试命令、禁止改动），新成员首次派活自动附带；
- 可配置 `verifyCommand`：成员报 `done` 时插件在工作目录执行，真实结果作为证据；面板显示「已验证 / 验证未通过」。

### 批量改模型（0.3 起）

团队详情菜单「批量设置模型」：勾选要改的成员（可全选/全不选），选模型与推理强度后应用到已勾选项；未勾选的成员保持不变。

### 任务依赖与背压（0.3 起）

- 派活支持 `after: [taskId…]`，前置未验收时任务挂起，验收后自动放行；
- `maxOpenPerMember`（默认 3）限制每人同时在手任务，超出留在出站队列；
- `cancel-task` / `reassign-task` 可止损或换人；
- `dod: [...]` 验收清单 + `checked` 逐项确认，未确认默认拒绝验收；
- `template: "<名字>"` 展开团队模板。

### 文档口（0.3 起）

项目里可以指定一个**文档角色**（团队成员之一）：

1. 派活时对需要文档的任务加 `docs: true`；
2. 任务进入待验收时，插件自动生成**文档工单**（同一批次的任务合并成一张），在文档角色空闲时下发；
3. 文档角色更新文档后，用 `team_doc { action: 'complete', ticketId, summary, paths }` 登记；
4. Lead 验收时校验：该任务的工单未完成则拒绝（`team_accept { force: true }` 可强制通过并留痕）；
5. 面板显示「文档待更新 N」，任务卡显示文档状态。

工单里已经带齐素材（任务结论、证据、改动文件），文档角色不需要重读代码。

### 汇报契约（0.2 起）

`team_report` 必填四个字段，缺 `evidence` 直接拒收：

| 字段 | 说明 |
| --- | --- |
| `taskId` | 派活消息里的「任务编号」；无来源的发现填 `adhoc` |
| `state` | `progress`（只更新看板，不进 Lead 上下文）/ `done`（进入待验收）/ `blocked`（需要决定） |
| `summary` | ≤160 字，一句话结论 |
| `evidence` | 证据：命令输出、测试结果或 commit |

可选：`changed[]`、`risks[]`、`needsDecision`、`body`（详情只存台账，不推送）。

投递规则：只有 `done` / `blocked` / `needsDecision` 会唤醒 Lead；一次最多 8 条、总计 ≤1200 字，每小时最多 6 次、间隔 ≥60 秒；`progress` 只写台账与看板。
`done` 不会直接关闭任务，而是进入 **待验收**：面板上「通过验收」才算关闭，「打回」会把原因发回该成员并要求重新带证据汇报。

工具按**调用者所在团队**解析：每支团队的 Lead 只看到本团队，成员的汇报只进本队队列。

## 数据文件

| 文件 | 内容 |
| --- | --- |
| `$DSH_HOME/session-team/teams.json` | 团队清单（名字、工作目录、Lead、成员）+ 当前选中的团队 |
| `$DSH_HOME/session-team/ledger.json` | 派活台账 + 未送达汇报（按 `teamId` 归属） |
| `$DSH_HOME/session-team/reports.jsonl` | **只追加**的汇报日志：内存淘汰或重启后仍可按 id 完整回取 |
| `$DSH_HOME/session-team/reports-archive.jsonl` | 超出内存上限的旧汇报归档（先落盘再淘汰） |

旧版的单团队 `roster.json` / Config `members` 会在首次启动时迁移成一支 `team-legacy` 团队。

## 开发

```sh
npm install
npm test                 # node --test test/*.test.mjs（20 个用例，含多团队隔离/重启恢复）
node --check index.js
node --check client.js
```

CI：`.github/workflows/ci.yml`（push/PR 跑语法检查 + JSON 校验 + 测试）；
发版：推 `v*` 标签触发 `.github/workflows/release.yml`（校验 tag 与 package.json 版本一致、
打包 `npm pack`、创建 GitHub Release 并上传 tgz、可选通知市场同步）。

## 版本

当前 **0.3.1**。版本号由作者（用户）决定：**未经用户明确同意不要修改**。
变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## License

MIT © Ronnie-Young
