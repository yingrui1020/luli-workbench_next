import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';

await build({
  stdin: {
    contents:
      "import cytoscape from 'cytoscape'; import fcose from 'cytoscape-fcose'; cytoscape.use(fcose); export default cytoscape;",
    resolveDir: process.cwd(),
    sourcefile: 'network-engine.mjs',
  },
  bundle: true,
  format: 'esm',
  minify: true,
  target: 'es2022',
  outfile: 'public/vendor/cytoscape.esm.min.mjs',
  legalComments: 'inline',
});
const packages = ['cytoscape', 'cytoscape-fcose', 'cose-base', 'layout-base'];
await writeFile(
  'public/vendor/cytoscape.LICENSE',
  (
    await Promise.all(
      packages.map(
        async name =>
          `\n${name}\n${'='.repeat(name.length)}\n${await readFile(`node_modules/${name}/LICENSE`, 'utf8')}`
      )
    )
  ).join('\n')
);
