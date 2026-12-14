import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { teamSettings } from './src/materials/sharing/feishu.mjs';
import { startDataService } from './src/materials/store/data-service.mjs';
import { applyLarkConfig } from './src/shared/storage-utils.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const configFile = resolve(process.env.LULI_CONFIG_FILE || join(here, 'local.config.json'));
const configRoot = dirname(configFile);
const local = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {};
applyLarkConfig(local);
const root = process.env.LULI_MATERIAL_ROOT || local.dataService?.root;
if (!root) throw Error('尚未配置独立资料目录');
const voiceFile = process.env.LULI_VOICE_CONFIG || local.voiceConfig;
const voiceConfig = voiceFile
  ? JSON.parse(readFileSync(resolve(configRoot, voiceFile), 'utf8'))
  : null;
const legacyRoot =
  process.env.LULI_IMPORT_LEGACY === '0' || local.dataService?.importLegacy === false
    ? null
    : process.env.LULI_LEGACY_ROOT || local.dataRoot;
const teamConfig =
  process.env.LULI_MATERIAL_ROOT && !process.env.LULI_CONFIG_FILE ? null : teamSettings(local);
delete process.env.LULI_FEISHU_APP_SECRET;
delete process.env.LULI_TEAM_KEY;
const service = await startDataService({
  root,
  teamConfig,
  codeRoot: here,
  workbenchUrl:
    process.env.LULI_WORKBENCH_URL ||
    (!process.env.LULI_MATERIAL_ROOT ? 'http://127.0.0.1:' + Number(local.port || 55815) : null),
  port: Number(process.env.DATA_PORT || local.dataService?.port || 55816),
  legacyRoot,
  voiceConfig,
  automatic: process.env.LULI_AUTOMATION_DISABLED !== '1',
});
console.log(`陆离资料服务 http://127.0.0.1:${service.port}`);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await service.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
