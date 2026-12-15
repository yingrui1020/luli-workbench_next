# 陆离工作台（Luli Workbench）

**简体中文** | [English](README.en.md)

**陆离工作台**是一个本地优先、AI Native 的资料归档、知识本体、人员组织与项目跟进工作台。它将「不可变的原始资料存档」与「可追溯的知识提炼、独立审查与项目推进」清晰解耦，让人与外部 AI Agent（通过 MCP）围绕同一份有据可查的业务事实协同工作。

## 核心特性

- **双服务本地优先架构**：
  - **独立资料服务（`data-server.mjs`）**：负责来源登记、不可变原文与附件快照、去重、按版本检索、共享人员与组织名册、本地飞书采集及人工导入。
  - **工作台服务（`server.mjs`）**：负责本体管理、指南与综述维护、绑定原文依据的事实/规则/关系、独立审查与人工裁决队列、独立目标项目时间轴，以及多 Agent 并发编排。
- **严谨的证据溯源与独立审查**：每条提炼出的知识都锚定到具体的资料版本、段落、群消息或原图；执行会话与独立审查会话天然隔离，支持受限自动返工、三轮复盘与人工把关发布。
- **开箱即用的 MCP 与 CLI**：内置工作台 MCP（`mcp-server.mjs`）、资料中心 MCP（`data-mcp.mjs`）及只读命令行入口（`agent.mjs`），方便外部 Agent 跨项目读取业务规则与分工。
- **隐私隔离与灵活部署**：业务数据库、原文和配置与代码目录严格分离；原生支持飞书／Lark 官方公共域名（`feishu.cn`、`larkoffice.com`、`larksuite.com`），并可通过配置无缝扩展自定义私有域名与默认租户。

## 系统架构

```mermaid
flowchart LR
    UI["浏览器界面（/ 与 /materials/）"] --> WB["工作台服务（server.mjs :55815）"]
    UI --> DS["独立资料服务（data-server.mjs :55816）"]
    MCP1["外部 MCP 客户端"] --> WBMCP["mcp-server.mjs"] --> WB
    MCP2["外部 MCP 客户端"] --> DSMCP["data-mcp.mjs"] --> DS
    WB -- "只读 HTTP 与冻结清单" --> DS
    WB --> GitDB["本体 Git 仓库 + SQLite（dataRoot）"]
    DS --> RawDB["不可变原文与附件 + SQLite（dataService.root）"]
    DS --> Col["本地采集器（scripts/collectors/）"]
```

## 快速开始

### 1. 环境准备

- **Node.js `>= 24`**（使用内置 `node:sqlite` 与 `node:test`）
- **Python `>= 3.10`**（用于本地文档、群聊、会议采集与解析脚本）
- 可选：[`lark-cli`](https://github.com/larksuite/cli)（用于本地飞书／Lark 资料采集）、Codex CLI（用于本体知识提炼与独立审查 Agent）

### 2. 获取代码并安装依赖

```bash
git clone https://github.com/yingrui1020/luli-workbench_next.git
cd luli-workbench_next
npm ci
```

### 3. 创建本机配置

复制空白示例模板为 `local.config.json`（已被 Git 忽略），并将数据目录指向**代码目录以外**的绝对路径：

```bash
cp local.config.example.json local.config.json
```

```json
{
  "dataRoot": "/absolute/path/to/luli-ontology-data",
  "port": 55815,
  "ontologyConcurrency": 8,
  "larkTenant": "default",
  "larkDomains": [],
  "dataService": {
    "root": "/absolute/path/to/luli-materials-data",
    "port": 55816,
    "url": "http://127.0.0.1:55816",
    "importLegacy": false
  }
}
```

#### 飞书／Lark 租户与自定义域名配置说明

- **`larkTenant`**（或环境变量 `LULI_LARK_TENANT`，默认为 `"default"`）：当链接里带租户子域名（如 `https://acme.feishu.cn/docx/...`）时系统会自动识别；当来源本身不含子域名（如 `oc_` 群 ID、会议、通讯录、头像、`applink` 链接）时，统一使用此处配置的默认租户标识。
- **`larkDomains`**（或环境变量 `LULI_LARK_DOMAINS`，逗号分隔）：可选，用于私有化部署场景扩展自定义飞书／Lark 域名；官方公共域名（`feishu.cn`、`larkoffice.com`、`larksuite.com`）默认始终保留。

#### 企业访客访问（可选）

个人工作台默认不开启访客访问。启用前先核对[访客可见范围](docs/product/workbench-product-rules.md#访客可以查看什么)。不要把个人工作台或资料服务直接暴露给其他人。

团队部署的工作台和资料服务使用一致的私有配置。在 `team` 中设置 `enabled: true`、站点地址 `origin`、飞书应用 `appId`、企业 `tenantKey`、负责人 `ownerOpenId` 和开放的本体 `ontology`。两项服务使用相同的 `LULI_FEISHU_APP_SECRET` 和 `LULI_TEAM_KEY`（64 位十六进制字符串），只通过私有环境注入。企业站点使用 HTTPS，飞书应用的网页登录回调地址为站点地址加 `/team/callback`。

- 设置 `team.guestAccess: true` 显示「飞书访客登录」。飞书应用的可用范围应覆盖计划开放的同事。
- 负责人和已有成员继续从成员入口登录。用 `team.memberOpenIds` 数组指定允许新增的成员，空数组表示不新增。已有账号通过「工作台账号」暂停访问。关闭访客时显式设为 `false`，仍保留新增成员限制。两个字段都省略时沿用旧团队模式，同企业账号可自助加入。
- 本地可运行 `LULI_VERIFY_GUEST=1 LULI_VERIFY_SEPARATE=1 npm run check:team-ui`。验收使用临时数据和模拟飞书身份，不连接正式资料库。

#### 升级已有资料库

保留原来的 `local.config.json` 和两个数据目录。升级前，核对旧资料来源保存的 `tenant` 值，将原租户填入 `larkTenant`。如果设置了环境变量 `LULI_LARK_TENANT`，以环境变量为准。示例中的 `default` 适用于新建资料库。

重启两项服务后，在「资料中心 → 资料库」预览导入一条已经登记的会议链接。页面应识别为已有来源，并保留原来的版本和设置。如果提示核对租户，先检查配置，再用同一链接重试。

### 4. 启动服务

建议先启动资料服务，再启动工作台服务：

```bash
npm run start:data   # 健康检查：http://127.0.0.1:55816/health（独立资料页：/materials/）
npm start            # 健康检查：http://127.0.0.1:55815/api/health（统一工作台：/）
```

> 若 `local.config.json` 未配置独立 `dataService`，执行 `npm start` 时工作台会自动在进程内拉起资料服务。

## MCP 与命令行接入

在支持 MCP 的客户端（如 Codex CLI）中注册两个服务：

```bash
codex mcp add luli_workbench -- node /absolute/path/to/repo/mcp-server.mjs
codex mcp add luli_data -- node /absolute/path/to/repo/data-mcp.mjs
```

只读命令行示例：

```bash
node agent.mjs read ops guide
node agent.mjs search ops '查询词'
```

## 目录结构

```text
.
├── server.mjs                    # 工作台 HTTP 服务入口
├── data-server.mjs               # 独立资料服务 HTTP 入口
├── mcp-server.mjs                # 工作台与本体 MCP 服务入口
├── data-mcp.mjs                  # 资料中心与人员 MCP 服务入口
├── agent.mjs                     # 本机只读 CLI 入口
├── local.config.example.json     # 空白配置示例模板
├── src/
│   ├── shared/                   # 跨服务纯规则（Markdown、来源身份、租户与域名识别）
│   ├── runtime/                  # 启动目录保护、HTTP 路由、静态白名单、备份保留清理
│   ├── clients/                  # 本机资料 HTTP 客户端与 Codex RPC 客户端
│   ├── materials/                # 资料主库、按版本目录、同步流水线与资料整理
│   ├── people/                   # 共享人员、公司组织与项目分工名册、头像与会议发言
│   └── workbench/                # 知识存储、Agent 执行与独立审查、项目、关系探索与组合查询
├── public/
│   ├── index.html                # 统一工作台页面入口
│   ├── materials.html            # 独立资料中心页面入口
│   ├── styles/                   # 设计变量、公共控件与模块样式
│   ├── core/                     # 路由、公共外框、安全模板与阅读/编辑基础组件
│   ├── ontology/                 # 本体视图、知识探索、关系画布与知识图谱
│   ├── materials/                # 资料库、同步设置与提炼弹窗
│   ├── people/                   # 人员目录、组织工作区与团队关系图
│   ├── projects/                 # 项目工作区、时间轴与项目说明
│   ├── agents/                   # Agent 管理、模型设置与批次执行记录
│   └── vendor/                   # 浏览器第三方依赖打包产物
├── scripts/
│   ├── checks/                   # 语法、设计规范、控件可达性、代码健康与开源合规检查
│   ├── build/                    # 前端依赖构建脚本（关系图、Markdown 编辑器）
│   ├── collectors/               # Python 飞书采集、解析、语音处理与 macOS OCR 脚本
│   ├── verify/                   # 浏览器端到端验收脚本（Playwright）
│   └── ops/                      # 初始化与备份恢复运维脚本
├── skills/                       # 内置 Agent 工作方法 Skills
├── docs/                         # 产品、设计与工程规范文档
└── test/                         # 按领域分层的 Node 与 Python 自动化测试
```

## 检查、构建与验收

```bash
npm run check          # 语法检查 + 设计规范 + 代码健康 + 开源合规扫描 + 全部 Node/Python 测试
npm run build          # 设计规范 + 公共控件与静态资源可达性 + 代码健康 + 开源合规扫描
npm run format:check   # Prettier 格式统一检查
```

首次运行浏览器验收时，先安装与项目依赖配套的 Chromium。两项验收分别使用临时资料库和虚构数据，GitHub CI 也会执行。

```bash
npx playwright install chromium
npm run check:ontology-ui
npm run check:knowledge-evidence
```

已有 Google Chrome 的本机也可设置 `LULI_BROWSER_CHANNEL=chrome` 使用已安装的浏览器。

## 规范文档

- [产品与业务规则](docs/product/workbench-product-rules.md)
- [通用设计规范](docs/design/workbench-design-system.md)
- [工作台架构与模块边界](docs/engineering/workbench-architecture.md)
- [工程与协作规范](docs/engineering/project-conventions.md)
- [规范索引](docs/README.md) · [实现与验收状态](docs/status.md)
- [贡献指南](CONTRIBUTING.md)

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
