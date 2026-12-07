import { build } from 'esbuild';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const folder = 'public/vendor';
const options = {
  bundle: true,
  format: 'esm',
  minify: true,
  target: 'es2022',
  legalComments: 'inline',
  metafile: true,
};
const parser = await build({
  ...options,
  entryPoints: ['node_modules/marked/lib/marked.esm.js'],
  outfile: 'src/shared/vendor/marked.esm.mjs',
});
const engine = await build({
  ...options,
  // Quote multiline strings so Markdown hard breaks keep their spaces in the bundle.
  supported: { 'template-literal': false },
  stdin: {
    contents:
      "export {Editor} from '@tiptap/core'; export {StarterKit} from '@tiptap/starter-kit'; export {TableKit} from '@tiptap/extension-table'; export {Markdown} from '@tiptap/markdown';",
    resolveDir: process.cwd(),
  },
  plugins: [
    {
      name: 'shared-markdown-parser',
      setup(builder) {
        builder.onResolve({ filter: /^marked$/ }, () => ({
          path: './marked.esm.mjs',
          external: true,
        }));
      },
    },
  ],
  outfile: folder + '/markdown-editor.esm.mjs',
});
const packages = new Set();
for (const filename of [
  ...Object.keys(parser.metafile.inputs),
  ...Object.keys(engine.metafile.inputs),
]) {
  const match = filename.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (match) packages.add(match[1]);
}
const notices = [];
for (const dir of [...packages].sort()) {
  const license = (await readdir(dir)).find(name =>
    /^(?:licen[sc]e|copying)(?:\.(?:md|txt))?$/i.test(name)
  );
  if (!license) throw Error('找不到依赖的许可文件 ' + dir);
  const { name, version } = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  notices.push(name + ' ' + version + '\n' + (await readFile(path.join(dir, license), 'utf8')));
}
await writeFile(folder + '/markdown.LICENSE', notices.join('\n\n'));
