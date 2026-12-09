# 陆离工作台实现与验收状态

本文件集中记录各模块的实施状态与工程治理记录，与[产品与业务规则](product/workbench-product-rules.md)和[通用设计规范](design/workbench-design-system.md)分离维护。

## 核心模块运行状态

| 模块 | 当前状态 | 规范入口 |
| --- | --- | --- |
| 通用视觉基准（白顶灰底、小字号列表与公共控件） | 已上线，正式页面共用 `public/styles/tokens.css` / `controls.css` / `styles.css` | [通用设计规范](design/workbench-design-system.md) |
| 统一工作台外框与 5 模块导航 | 已上线，前端按 `core / ontology / materials / people / projects / agents` 分层承接 | [架构与模块边界](engineering/workbench-architecture.md) |
| 本体管理与知识探索 | 已上线并持续迭代，支持冻结版本提炼、两轮自动返工、三轮复盘与独立审查 | [本体管理与知识探索方案](design/ontology-workspace-design.md) |
| 资料中心与共享人员 | 独立资料服务与工作台内嵌双入口；支持飞书／Lark 官方域名及可配置私有域名与默认租户 | [资料中心重构方案](design/materials-workspace-design.md) |
| 人员与组织名册 | 组织、岗位、成员与项目分工已接入；声纹自动关联等待跨会议效果验收 | [人员与组织方案](design/people-organization/README.md) |
| 项目模块 | 独立项目列表、纵向时间轴、项目说明与自动跟进已上线 | [项目模块设计](design/project-workspace-design.md) |

## 工程治理记录

- **2026-12-09（全链路防丢知识、省 Token、解死锁与自动化护栏优化）**：
  - 根治常规推理档位下的会话轮转失忆与漏提问题：修复新开会话重注提炼方法手册与工作记忆交接，实装未交代片段防吞保护、随页预附已有对象与知识明细、按小节紧凑脱水喂料及独立审查零产出章节覆盖抽检。
  - 解开提案与发布死锁：开放首轮提炼草稿自修，支持预算上限顺延续跑与已提候选先行送审，拆解跨轮巨型提案连坐，补充陈旧废草稿归档清理与关联基线刷新，修复综述审查单会话无限膨胀及中途被新知识打断作废问题。
  - 升级飞书采集解析与同步稳定性：消除原生表格重复块与行号错位假修改，收紧小修订局部变更窗口敏感词检测，补齐表格合并格展开、原位内嵌表、群聊合并转发与编辑撤回增量检测、短会议时间格式及装饰小图过滤，增加自动同步超长资料暂缓阈值并将写后大附件哈希移出数据库写锁。
  - 完善前端选资料提炼状态与篇幅预警、批次与子任务恢复按钮、主本体未完结草稿清理、千级知识分页与画布防抖，以及全量 CSS 变量引用一致性检查。
- **2026-12-07（面向开源的冗余清理、脱敏与全仓分层重组）**：
  - 移除历史阶段交互原型、旧试点通道、一次性迁移与个人发布脚本，以及已废弃的试跑配置。
  - 将飞书／Lark 租户与域名全面配置化（`larkTenant` / `LULI_LARK_TENANT` 与 `larkDomains` / `LULI_LARK_DOMAINS`），并新增 `scripts/checks/check-open-source.mjs` 纳入 `npm run check` 与 `npm run build` 持续把关。
  - 根目录收敛至 5 个稳定入口（`server.mjs`、`data-server.mjs`、`mcp-server.mjs`、`data-mcp.mjs`、`agent.mjs`），72 个老模块全部按域归位至 `src/`，同时将 6 个跨端纯规则模块收归 `src/` 并经由 `src/runtime/browser-modules.mjs` 白名单向浏览器提供。
  - 完成 `public/`（7 个子目录）、`scripts/`（5 个子目录）与 `test/`（9 个领域目录）全面分层，并补齐 MIT 协议、配置示例模板、贡献指南与中英双语说明文档。
- **2026-12-02（系统性架构与工程改进）**：
  - 接入 Prettier 全库统一格式，新增全量语法检查、代码健康检查、默认自动转义模板 `html.mjs`、统一静态资源白名单与声明式路由工具。
  - 拆分前端 5 大模块控制器，补齐间距变量并将样式与色板约束纳入自动化构建检查。
