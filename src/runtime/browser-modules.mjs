// These pure modules are shared with the browser. All HTTP entry points use this allowlist.
const files = new Set([
  'src/workbench/knowledge/knowledge-schema.mjs',
  'src/workbench/knowledge/guide-markdown.mjs',
  'src/workbench/knowledge/overview-catalog.mjs',
  'src/workbench/projects/project-document-model.mjs',
  'src/workbench/projects/project-brief.mjs',
  'src/workbench/projects/project-progress.mjs',
  'src/workbench/agents/run-timing.mjs',
  'src/shared/source-list.mjs',
  'src/shared/page-list.mjs',
  'src/shared/markdown-structure.mjs',
  'src/shared/vendor/marked.esm.mjs',
]);

export const browserModuleFiles = Object.freeze([...files]);
export function browserModuleFile(pathname) {
  const file = pathname.startsWith('/materials/')
    ? pathname.slice('/materials/'.length)
    : pathname.slice(1);
  return files.has(file) ? file : null;
}
