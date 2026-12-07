# Contributing to Luli Workbench

Thank you for your interest in contributing to **Luli Workbench**!

## Prerequisites

- **Node.js** `>= 24` (uses built-in `node:sqlite`, `node:test`, and native ESM)
- **Python** `>= 3.10` (for local source collector and parser scripts)
- Optional: `lark-cli` (for Feishu / Lark local collection) and Codex CLI (for Agent knowledge extraction & independent review)

## Setup & Verification

```bash
npm ci
npm run check         # syntax, design contract, code health, open-source hygiene, Node & Python tests
npm run build         # design spec, browser static allowlists, code health, open-source hygiene
npm run format:check  # Prettier check
npx playwright install chromium
npm run check:knowledge-evidence
npm run check:ontology-ui
```

Format code before opening a pull request:

```bash
npm run format
```

## Architecture Boundaries

- **Keep root clean**: Only the 5 stable entrypoints (`server.mjs`, `data-server.mjs`, `mcp-server.mjs`, `data-mcp.mjs`, `agent.mjs`) belong at the repository root. Place new server modules under `src/` according to [Workbench Architecture](docs/engineering/workbench-architecture.md).
- **Keep domain rules pure**: Modules under `src/` must never import from `public/`. Shared pure modules used by both Node and the browser live under `src/` and are explicitly allowlisted in `src/runtime/browser-modules.mjs`.
- **Keep data and code separate**: Never commit personal databases, `local.config.json`, credentials, internal domains, or real user data. `npm run check:opensource` runs automatically as part of `npm run check` and `npm run build`.
- **Use design tokens**: All stylesheets in `public/styles/` (except `tokens.css`) must reference CSS variables defined in `public/styles/tokens.css`, verified by `npm run check:design` and `npm run check:health`.

## Reference Docs

- [Product & Business Rules](docs/product/workbench-product-rules.md)
- [Design System](docs/design/workbench-design-system.md)
- [Workbench Architecture](docs/engineering/workbench-architecture.md)
- [Engineering Conventions](docs/engineering/project-conventions.md)
