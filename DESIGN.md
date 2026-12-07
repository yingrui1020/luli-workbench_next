# 陆离工作台产品与设计规范

本文件是产品与设计规范的统一入口。后续页面、组件与交互遵循[通用设计规范](docs/design/workbench-design-system.md)；产品职责、AI native 原则与跨模块业务约束遵循[产品与业务规则](docs/product/workbench-product-rules.md)。工程约束见[工程与协作规范](docs/engineering/project-conventions.md)，运行与检查入口见 [README](README.zh-CN.md)，模块实现与验收状态见[实现与验收状态](docs/status.md)。

## 模块方案索引

- **本体管理与知识探索**：[本体管理与知识探索方案](docs/design/ontology-workspace-design.md) · [本体并发编排与增量更新方案](docs/product/ontology-orchestration-design.md)
- **资料中心与采集**：[资料中心重构方案](docs/design/materials-workspace-design.md) · [资料中心更新与全量检查方案](docs/design/materials-sync-design.md)
- **人员与组织**：[人员与组织系统设计](docs/design/people-organization/README.md) · [会议发言人关联方案](docs/design/meeting-speakers/README.md)
- **项目模块**：[项目模块设计](docs/design/project-workspace-design.md)

## 视觉基准

正式系统采用“白顶灰底”桌面基准（白色页头、独立灰底搜索区、白色工作区），所有页面复用 `public/styles/tokens.css` 与 `public/styles/controls.css`。具体色值、间距、字号与控件规范统一由[通用设计规范](docs/design/workbench-design-system.md)维护，并通过 `npm run build` 自动校验对比度与变量一致性。
