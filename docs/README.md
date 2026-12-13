# 规范索引

本目录维护陆离工作台的有效产品、设计与工程规范。

## 核心规范

| 类型 | 入口 | 用途 |
| --- | --- | --- |
| 开发入口 | [AGENTS.md](../AGENTS.md) | 任务范围、产品判断与协作规则（配合本地忽略的 `AGENTS.local.md`） |
| 产品规则 | [产品与业务规则](product/workbench-product-rules.md) | 产品职责、AI native 原则与跨模块业务约束 |
| 设计入口 | [DESIGN.md](../DESIGN.md) | 产品与设计方案总索引 |
| 设计与体验 | [通用设计规范](design/workbench-design-system.md) | 区分必须遵守的规则、常用做法和自主设计空间，按用户任务验收 |
| 系统架构 | [工作台架构与模块边界](engineering/workbench-architecture.md) | 双服务分工、分层目录归属与核心验收用例 |
| 工程约定 | [工程与协作规范](engineering/project-conventions.md) | 写入边界、数据安全、运行与交付检查要求 |
| 实现状态 | [实现与验收状态](status.md) | 各模块上线状态与工程治理记录 |
| 运行说明 | [README.md](../README.md) · [English](../README.en.md) | 本地启动、配置、飞书租户与私有域名设置、MCP 接入与验收命令 |

## 模块方案

- **本体**：[本体管理与知识探索](design/ontology-workspace-design.md) · [本体持续更新与执行记录](product/ontology-agent-release.md) · [本体并发编排与增量更新](product/ontology-orchestration-design.md)
- **资料中心**：[资料中心重构方案](design/materials-workspace-design.md) · [更新与全量检查方案](design/materials-sync-design.md)
- **人员与组织**：[人员与组织方案](design/people-organization/README.md) · [职责引用方案](design/people-organization/duty-reference-design.md) · [会议发言人关联方案](design/meeting-speakers/README.md)
- **项目**：[项目模块设计](design/project-workspace-design.md)
