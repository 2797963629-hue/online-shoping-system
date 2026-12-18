# Codex 技能使用教程 · 购go 实例

## 第一次用，先做一次只读检查

在 Codex 中打开购go项目，把下面这段发到聊天框。它只要求分析，不会授权修改文件、运行压测或推送代码。

> 请使用 Superpowers 的 systematic-debugging 技能，只读检查 GG-020。为什么登录后打开商城首页，可能同时建立两条 SSE 长连接？请列出前端调用点、服务端订阅范围和一种复现方法。区分代码推断与实测结果。不要改文件、启动服务或操作 Git。

**怎样判断回答有用？** 看它有没有找到公开商品通知和顾客私有通知的创建位置，能不能解释什么时候建立或关闭连接。只读分析可以给出复现步骤。若没有浏览器实测，就不应断言已经观察到具体连接数。

## 怎么选中技能

1. **在当前对话中**，直接说“请使用 Superpowers 的 systematic-debugging”。不确定名称时，可以先问“只列出本会话可用的 Superpowers 技能及各自用途，暂不执行任务”。
2. **在 ChatGPT 桌面应用中**，可以从侧栏的 Skills 查看技能，在聊天输入框中用 `@` 查找并选中。**在 Codex CLI 和 IDE 扩展中**，可用 `/skills` 或输入 `$` 选择。不同界面的快捷方式可能不同，菜单显示的名称优先。[官方技能指南](https://learn.chatgpt.com/docs/build-skills)
3. **写清四件事**。指定要用的技能、要解决的问题、允许执行到哪一步、希望看到哪些证据。Codex 也可以根据任务自动选择技能。特别在意执行方式时，请直接点名。

## 什么时候用哪个技能

项目的 [AGENTS.md](../../AGENTS.md) 规定长期协作规则，包括谁能提交、在哪测试和如何交付。Skill 把反复使用的工作方法写成步骤。插件可以打包多个技能，Superpowers 就是一组开发技能。子智能体负责实际执行分配给它的工作。[官方定制指南](https://learn.chatgpt.com/docs/customization/overview) · [项目规则的加载方式](https://learn.chatgpt.com/docs/agent-configuration/agents-md)

下表使用本项目采用的 Superpowers 技能名。可用项取决于当前环境。

| 你要做什么 | 选择的技能 | 期望得到什么 |
| --- | --- | --- |
| 新功能的业务边界还没想清楚 | `brainstorming` | 澄清需求，比较方案，确定验收条件 |
| 需求已确认，准备拆任务 | `writing-plans` | 按文件、依赖和验证步骤拆解计划 |
| 页面异常、测试失败 | `systematic-debugging` | 复现条件、根因证据、尚未证实的推测 |
| 修复缺陷或实现新行为 | `test-driven-development` | 先看到测试因目标问题失败，再修改实现并验证通过 |
| 两个独立问题可以分别调查 | `dispatching-parallel-agents` | 各自的调查结果、证据和统一结论 |
| 按计划逐项委派实现和审查 | `subagent-driven-development` | 每项由实现者完成后再复核 |
| 由主会话直接执行已确认的计划 | `executing-plans` | 分步骤执行、记录结果和阻塞 |
| 提交前请人独立复核 | `requesting-code-review` | 有代码位置和影响说明的审查意见 |
| 处理审查反馈 | `receiving-code-review` | 核实意见是否成立，说明处理依据 |
| 宣布完成前 | `verification-before-completion` | 当前版本的实际验证结果、未测项和剩余风险 |

## 三条可直接复制的指令

### 只出方案

> 使用 Superpowers 的 brainstorming，评估登录顾客如何用一条连接同时接收商品与个人消息。比较两种方案，说明访客、换号、登出时会发生什么。只在聊天里回答，不写文件，不进入开发。

### 并行调查两个独立问题

> 使用 Superpowers 的 dispatching-parallel-agents，安排两名子智能体并行只读调查。第一名检查商品列表的重复请求，第二名检查库存预占的并发测试。分别给出文件位置和证据，由你汇总。不要改代码，不要写库。

### 已确认范围后再实施

> 按已确认的任务书实施。只选择一种计划执行方式。对行为变更使用 test-driven-development，先复现问题再修复。提交前使用 verification-before-completion，列出执行命令、结果和未测项。写入测试只用隔离库，按项目要求记录和交付。

第一条用于讨论，第二条会实际派工，第三条授权开发和交付。请按本次目标选用。查因、测试和验收可以依次组合，同一份计划只选一种实施方式。

## 如何安装或自己编写技能

- **安装前先看现有清单**。在 Codex 里可以发“请用 `$skill-installer` 列出可安装的技能，仅列清单，不安装”。确定需要后再提供技能名或可信仓库地址。如果会话里已有 Superpowers，就可直接练习。[官方安装说明](https://learn.chatgpt.com/docs/build-skills#install-curated-skills-for-local-use)
- **自建技能**。可以发“用 `$skill-creator` 帮我设计一个只读的订单对账审查技能。先给出触发条件、输入、输出和示例，等我确认再写文件”。仅在多个任务中需要反复复用时才值得创建。[官方创建说明](https://learn.chatgpt.com/docs/build-skills#create-a-skill)
- **手写技能**。项目共享技能可放在 `.agents/skills/<技能名>/SKILL.md`，跨项目的个人技能可放在 `~/.agents/skills/<技能名>/SKILL.md`。技能文件开头需要 `name` 和 `description`。下面是教学示例，未安装到本项目。[官方目录说明](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)

```markdown
---
name: order-review
description: 用户要求只读审查订单付款与库存一致性时使用。纯 UI 修改不触发。
---

1. 阅读付款、库存预占与回滚的实现和已有测试。
2. 分别检查重复付款、库存不足、取消订单三种情况。
3. 给出代码位置、证据和缺失用例。只读分析，不运行写入测试。
```

试用新技能时，先用一个应当触发的场景，再用一个不应触发的场景。找不到技能时，核对名称、项目目录和插件启用状态。新安装的技能仍未显示时，可重启 Codex 后再检查。[官方技能指南](https://learn.chatgpt.com/docs/build-skills)
