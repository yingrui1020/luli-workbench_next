# 陆离工作台产品与设计规范

本文件是产品与设计规范的统一入口。后续页面、组件与交互遵循[通用设计规范](docs/design/workbench-design-system.md)；产品职责、AI native 原则与跨模块业务约束遵循[产品与业务规则](docs/product/workbench-product-rules.md)。工程约束见[工程与协作规范](docs/engineering/project-conventions.md)，运行与检查入口见 [README.md](README.md)，模块实现与验收状态见[实现与验收状态](docs/status.md)。

## 模块方案索引

先按[本次任务的范围](AGENTS.md#产品判断与设计范围)判断可以调整什么。模块方案中的业务规则、已确认决定、当前实现和历史记录按[规范归属](docs/design/workbench-design-system.md#适用范围与规则归属)使用。

- **本体管理与知识探索**：[本体管理与知识探索方案](docs/design/ontology-workspace-design.md) · [任务执行与待确认](docs/product/ontology-agent-release.md) · [本体并发编排与增量更新方案](docs/product/ontology-orchestration-design.md)
- **资料中心与采集**：[资料中心重构方案](docs/design/materials-workspace-design.md) · [资料中心更新与全量检查方案](docs/design/materials-sync-design.md)
- **人员与组织**：[人员与组织系统设计](docs/design/people-organization/README.md) · [会议发言人关联方案](docs/design/meeting-speakers/README.md)
- **项目模块**：[项目模块设计](docs/design/project-workspace-design.md)

## 视觉基准

桌面工作台保留“白顶灰底”的视觉语言。列表便于扫描和比较，阅读页给正文留出空间，关系图突出探索对象，处理页让用户看到变化和依据。具体布局和操作位置由任务决定。颜色、排版和控件复用[公共基准](docs/design/workbench-design-system.md#设计变量)，按[设计流程与验收](docs/design/workbench-design-system.md#设计流程与验收)检查实际效果。
