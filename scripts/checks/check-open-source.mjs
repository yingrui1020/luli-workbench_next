import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SKIP_EXTS = new Set(['.png', '.webp', '.jpg', '.jpeg', '.gif', '.mp3', '.woff2', '.ico']);
const FORBIDDEN_PATHS = new Set(['.DS_Store', 'local.config.json', 'AGENTS.local.md']);

const RULES = [
  {
    label: '公司内部域名或命令行工具',
    pattern: /\b(?:bytedance|bytedcli|bytecloud|bytetech|gdpa\.bytedance\.net)\b/i,
  },
  {
    label: '本机绝对用户路径',
    pattern: /(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+\//,
  },
  {
    label: '疑似私钥或凭证',
    pattern:
      /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{26,}|github_pat_[A-Za-z0-9_]{24,}|glpat-[\w-]{18,}|sk-(?:proj-|svcacct-|ant-)?[A-Za-z0-9_-]{24,}|(?:AKIA|ASIA)[A-Z0-9]{16})/,
  },
  {
    label: '疑似飞书群、消息或用户标识（示例请使用虚构值）',
    pattern: /\b(?:oc|om|ou)_[a-f0-9]{32}\b/i,
  },
  {
    label: '内部业务示例词',
    pattern: /大促运营|美国大促运营/,
  },
];

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);

const failures = [];
for (const file of tracked) {
  const parts = file.split('/');
  if (parts.some(part => FORBIDDEN_PATHS.has(part) || part === '.private')) {
    failures.push(`${file}: 不应纳入公开版本库的私有或系统文件`);
    continue;
  }
  if (file === 'scripts/checks/check-open-source.mjs') continue;
  if (SKIP_EXTS.has(extname(file).toLowerCase())) continue;
  let content;
  try {
    content = readFileSync(resolve(root, file), 'utf8');
  } catch {
    failures.push(`${file}: 无法读取待检查文件`);
    continue;
  }
  for (const rule of RULES) {
    if (rule.pattern.test(content)) {
      failures.push(`${file}: 命中开源合规检查项「${rule.label}」`);
    }
  }
}

if (failures.length) {
  console.error(
    `开源合规检查未通过（${failures.length} 项）：\n${failures.map(f => '- ' + f).join('\n')}`
  );
  process.exitCode = 1;
} else {
  console.log(`开源合规检查通过：已扫描 ${tracked.length} 个受版本控制文件`);
}
