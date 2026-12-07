# Luli Workbench (陆离工作台)

[简体中文](README.md) | **English**

**Luli Workbench** is a local-first, AI-native knowledge, materials, people/organization, and project workbench. It separates immutable original source archiving from evidence-backed knowledge curation, independent AI review, and project tracking — giving both humans and external AI Agents (via MCP) one verifiable source of truth.

## Highlights

- **Dual-Service Local-First Architecture**:
  - **Materials Service (`data-server.mjs`)**: Owns source registration, immutable snapshots & attachments, deduplication, versioned search, shared people/organization rosters, and local Feishu/Lark or manual ingestion.
  - **Workbench Service (`server.mjs`)**: Owns ontologies, guides, Markdown overviews, evidence-bound facts/rules/relations, independent review queues, goal-based projects, and concurrent Agent orchestration.
- **Verifiable Evidence & Independent Review**: Every extracted knowledge item binds to exact source versions, blocks, chat messages, or images. Executor sessions and independent reviewer sessions are strictly separated, with automatic bounded rework and human-in-the-loop publishing.
- **Native MCP Support**: Ships two ready-to-use Model Context Protocol servers (`mcp-server.mjs` for workbench/ontology & `data-mcp.mjs` for materials/people) plus a read-only CLI (`agent.mjs`).
- **Privacy & Deployment Flexibility**: Business data lives completely outside the code repository. Supports official Feishu / Lark public domains (`feishu.cn`, `larkoffice.com`, `larksuite.com`) out of the box and custom private domains via configuration.

## Architecture Overview

```mermaid
flowchart LR
    UI["Browser Workbench (/ & /materials/)"] --> WB["Workbench Service (server.mjs :55815)"]
    UI --> DS["Materials Service (data-server.mjs :55816)"]
    MCP1["MCP Client"] --> WBMCP["mcp-server.mjs"] --> WB
    MCP2["MCP Client"] --> DSMCP["data-mcp.mjs"] --> DS
    WB -- "Read-only HTTP + frozen manifests" --> DS
    WB --> GitDB["Ontology Git + SQLite (dataRoot)"]
    DS --> RawDB["Immutable Snapshots + SQLite (dataService.root)"]
    DS --> Col["Local Collectors (scripts/collectors/)"]
```

## Quick Start

### 1. Prerequisites

- **Node.js `>= 24`** (uses built-in `node:sqlite` and `node:test`)
- **Python `>= 3.10`** (for local document/chat/meeting collectors)
- Optional: [`lark-cli`](https://github.com/larksuite/cli) for local Feishu/Lark collection; Codex CLI for Agent extraction & independent review.

### 2. Clone the Repository and Install Dependencies

```bash
git clone https://github.com/yingrui1020/luli-workbench_next.git
cd luli-workbench_next
npm ci
```

### 3. Configure Local Paths

Copy `local.config.example.json` to `local.config.json` (git-ignored) and set absolute directories **outside** the repository:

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

#### Feishu / Lark Tenant & Private Domain Options

- **`larkTenant`** (or env `LULI_LARK_TENANT`, defaults to `"default"`): Fallback tenant namespace used when an identifier cannot be derived from a URL subdomain (such as chat IDs `oc_...`, meetings, contacts, avatars, or `applink` URLs). URLs containing a tenant subdomain (e.g. `https://acme.feishu.cn/docx/...`) always extract the tenant automatically.
- **`larkDomains`** (or env `LULI_LARK_DOMAINS`, comma-separated): Optional additional domains for private/on-premises Feishu or Lark deployments alongside the built-in public domains (`feishu.cn`, `larkoffice.com`, `larksuite.com`).

#### Upgrading an existing materials library

Keep the existing `local.config.json` and both data directories. Before upgrading, check the `tenant` stored on an existing source and set `larkTenant` to that value. The `LULI_LARK_TENANT` environment variable takes precedence. The example's `default` value is intended for a new library.

Restart both services and preview an existing meeting link in the materials library. The preview should recognize the existing source and preserve its versions and settings. If prompted to check the tenant, correct the configuration and preview the same link again.

### 4. Start Services

Start the Materials Service first, then the Workbench Service:

```bash
npm run start:data   # http://127.0.0.1:55816/health  (standalone UI: /materials/)
npm start            # http://127.0.0.1:55815/api/health  (unified workbench: /)
```

> If `dataService` is omitted from `local.config.json`, `npm start` launches an in-process materials service automatically.

## MCP & CLI Usage

Register both local MCP servers in your MCP-compatible client (e.g., Codex CLI):

```bash
codex mcp add luli_workbench -- node /absolute/path/to/repo/mcp-server.mjs
codex mcp add luli_data -- node /absolute/path/to/repo/data-mcp.mjs
```

Read-only CLI examples:

```bash
node agent.mjs read ops guide
node agent.mjs search ops "query"
```

## Project Structure

```text
.
├── server.mjs                    # Workbench HTTP server entrypoint
├── data-server.mjs               # Standalone materials HTTP server entrypoint
├── mcp-server.mjs                # Workbench & ontology MCP server entrypoint
├── data-mcp.mjs                  # Materials & people MCP server entrypoint
├── agent.mjs                     # Read-only local CLI entrypoint
├── local.config.example.json     # Configuration template (copy to local.config.json)
├── src/
│   ├── shared/                   # Pure cross-service rules (Markdown, source identity, tenant/domain helpers)
│   ├── runtime/                  # Data dir guards, HTTP router, static allowlists, backup retention
│   ├── clients/                  # Local HTTP data client & Codex RPC client
│   ├── materials/                # Materials store, versioned catalog, sync/collectors, material organization
│   ├── people/                   # Shared people directory, org & duty rosters, avatars, meeting speakers
│   └── workbench/                # Knowledge store, Agent runtime & review, projects, exploration, queries
├── public/
│   ├── index.html                # Unified workbench page
│   ├── materials.html            # Standalone materials center page
│   ├── styles/                   # Design tokens, shared controls, and module styles
│   ├── core/                     # Router, shell, safe HTML template, reading/editing core
│   ├── ontology/                 # Ontology workspace, exploration, relation canvas & knowledge graph
│   ├── materials/                # Materials catalog, sync controls & extraction dialog
│   ├── people/                   # People directory, org workspace & team graph
│   ├── projects/                 # Project workspace, timeline & Markdown brief
│   ├── agents/                   # Agent directory, model settings & batch execution history
│   └── vendor/                   # Bundled browser dependencies (Cytoscape, TipTap, Marked)
├── scripts/
│   ├── checks/                   # Syntax, design contract, controls, code health & open-source compliance checks
│   ├── build/                    # Browser bundle builders (network graph & Markdown editor)
│   ├── collectors/               # Python Feishu/Lark collectors, parsers, voice worker & macOS OCR helper
│   ├── verify/                   # Browser E2E verification scripts (Playwright)
│   └── ops/                      # Initialization & backup restore utilities
├── skills/                       # Built-in Agent methodology skills
├── docs/                         # Product, design, and engineering specifications
└── test/                         # Domain-grouped Node & Python automated test suites
```

## Testing & Verification

```bash
npm run check          # Syntax, design contract, code health, open-source check, all Node & Python tests
npm run build          # Design spec, static allowlist reachability, code health & open-source check
npm run format:check   # Prettier formatting check
```

Install the matching Chromium build before the first browser run. Both checks use temporary libraries and fictional data and run in GitHub CI.

```bash
npx playwright install chromium
npm run check:ontology-ui
npm run check:knowledge-evidence
```

To use an existing Google Chrome installation, set `LULI_BROWSER_CHANNEL=chrome`.

## Documentation

- [Product & Business Rules](docs/product/workbench-product-rules.md)
- [General Design System](docs/design/workbench-design-system.md)
- [Workbench Architecture & Module Boundaries](docs/engineering/workbench-architecture.md)
- [Engineering & Collaboration Conventions](docs/engineering/project-conventions.md)
- [Documentation Index](docs/README.md) · [Implementation Status](docs/status.md)
- [Contributing Guide](CONTRIBUTING.md)

## License

Licensed under the [MIT License](LICENSE).
