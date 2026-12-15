// Single source of truth for static browser assets served by workbench and standalone data-service.

const SHARED_MATERIALS_JS = [
  'core/workbench-shell.mjs',
  'core/workbench-route.mjs',
  'core/materials.mjs',
  'core/html.mjs',
  'core/ui.mjs',
  'core/list-controls.mjs',
  'core/image-viewer.mjs',
  'core/markdown-editor.mjs',
  'core/reading-markdown.mjs',
  'core/workspace-cache.mjs',
  'materials/source-list.mjs',
  'materials/catalog-ui.mjs',
  'materials/material-search-results.mjs',
  'materials/material-sync-ui.mjs',
  'materials/materials-ui.mjs',
  'materials/catalog-removals.mjs',
  'materials/material-organization-ui.mjs',
  'materials/chat-distribution.mjs',
  'materials/catalog-records.mjs',
  'people/people-ui.mjs',
  'people/org-workspace.mjs',
  'people/person-avatar.mjs',
  'projects/project-document.mjs',
  'projects/project-document-model.mjs',
  'vendor/marked.esm.mjs',
  'vendor/markdown-editor.esm.mjs',
];

const SHARED_MATERIALS_CSS = ['styles/tokens.css', 'styles/controls.css', 'styles/styles.css'];

const WORKBENCH_ONLY_JS = [
  'access/start.mjs',
  'access/guest.mjs',
  'access/local-pages.mjs',
  'access/sync-status.mjs',
  'access/permissions.mjs',
  'access/picker.mjs',
  'access/worker.mjs',
  'core/app.mjs',
  'core/search.mjs',
  'core/workspace-state.mjs',
  'home/home-workspace.mjs',
  'home/home-knowledge.mjs',
  'home/home-charts.mjs',
  'ontology/workbench.mjs',
  'ontology/workbench-editor.mjs',
  'ontology/ontology-workspace.mjs',
  'ontology/ontology-model.mjs',
  'ontology/knowledge-schema.mjs',
  'ontology/guide-markdown.mjs',
  'ontology/overview-catalog.mjs',
  'ontology/review-questions.mjs',
  'ontology/exploration-view.mjs',
  'ontology/exploration-relations.mjs',
  'ontology/knowledge-graph.mjs',
  'ontology/graph.mjs',
  'ontology/network-view.mjs',
  'ontology/relation-canvas.mjs',
  'ontology/relation-fan.mjs',
  'ontology/relation-paths.mjs',
  'materials/extraction-dialog.mjs',
  'people/team-graph.mjs',
  'people/team-grouped-view.mjs',
  'people/team-graph-model.mjs',
  'people/business-team-overlay.mjs',
  'people/graph-portraits.mjs',
  'people/organization-knowledge.mjs',
  'people/duty-reference-picker.mjs',
  'projects/project-workspace.mjs',
  'projects/project-progress.mjs',
  'projects/project-progress-view.mjs',
  'projects/project-brief.mjs',
  'agents/agents-ui.mjs',
  'agents/agent-view.mjs',
  'agents/agent-task-dialog.mjs',
  'agents/agent-model-settings.mjs',
  'agents/agent-run-view.mjs',
  'agents/agent-run-chart.mjs',
  'agents/review-readability.mjs',
  'vendor/cytoscape.esm.min.mjs',
];

const WORKBENCH_ONLY_CSS = [
  'styles/access.css',
  'styles/home-workspace.css',
  'styles/agent-run-history.css',
  'styles/project-workspace.css',
  'styles/relation-canvas.css',
  'styles/team-graph.css',
];

function buildMap(entries) {
  return Object.freeze(Object.fromEntries(entries));
}

export const DATA_STATIC_ASSETS = buildMap([
  ['/materials/', ['materials.html', 'text/html']],
  ...SHARED_MATERIALS_JS.map(file => [`/materials/assets/${file}`, [file, 'text/javascript']]),
  ...SHARED_MATERIALS_CSS.map(file => [`/materials/assets/${file}`, [file, 'text/css']]),
]);

export const WORKBENCH_STATIC_ASSETS = buildMap([
  ['/', ['index.html', 'text/html']],
  ['/materials/', ['index.html', 'text/html']],
  ...SHARED_MATERIALS_JS.filter(file => file !== 'core/materials.mjs').map(file => [
    `/${file}`,
    [file, 'text/javascript'],
  ]),
  ...SHARED_MATERIALS_JS.map(file => [`/materials/assets/${file}`, [file, 'text/javascript']]),
  ...WORKBENCH_ONLY_JS.map(file => [`/${file}`, [file, 'text/javascript']]),
  ...SHARED_MATERIALS_CSS.map(file => [`/${file}`, [file, 'text/css']]),
  ...SHARED_MATERIALS_CSS.map(file => [`/materials/assets/${file}`, [file, 'text/css']]),
  ...WORKBENCH_ONLY_CSS.map(file => [`/${file}`, [file, 'text/css']]),
]);
