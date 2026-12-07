import { CodexRpc, listCodexModels } from '../../clients/codex-client.mjs';
import { AppError } from '../../shared/storage-utils.mjs';
import { MODEL_ROLES, modelPair, modelOverrides } from './agent-models.mjs';

// Listing available models never creates a thread or starts a model turn.
export async function readModelCatalog({
  cwd,
  rpcFactory = options => new CodexRpc(options),
} = {}) {
  const rpc = rpcFactory({ cwd });
  try {
    await rpc.initialize();
    const account = await rpc.request('account/read', {});
    if (account.account?.type !== 'chatgpt')
      throw new AppError('请先在本机 Codex 登录 ChatGPT 账号', 503);
    const models = new Map(),
      page = await listCodexModels(rpc);
    for (const item of page.data) {
      const id = item.model || item.id;
      if (!id) continue;
      models.set(id, {
        id,
        name: item.displayName || id,
        efforts: (item.supportedReasoningEfforts || []).map(entry => entry.reasoningEffort),
        defaultEffort: item.defaultReasoningEffort || null,
      });
    }
    if (!models.size) throw new AppError('Codex 未返回可用模型，请检查登录状态后刷新', 503);
    return {
      models: [...models.values()],
      checkedAt: new Date().toISOString(),
      provider: 'codex-chatgpt',
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('暂时无法读取 Codex 模型列表，请检查本机 Codex 后重试', 503);
  } finally {
    await rpc.close();
  }
}

export class AgentModelService {
  constructor(repo, { cwd, loadCatalog = () => readModelCatalog({ cwd }), ttl = 60000 } = {}) {
    this.repo = repo;
    this.loadCatalog = loadCatalog;
    this.ttl = ttl;
    this.cached = null;
    this.inflight = null;
  }
  settings() {
    const definition = this.repo.definition();
    const agents = this.repo.listAgents();
    const manager = agents.find(agent => agent.id === definition.id);
    return {
      defaults: this.repo.modelDefaults(),
      agents: [
        { ...definition, ...manager },
        ...agents.filter(agent => agent.id !== definition.id),
      ],
    };
  }
  async catalog({ refresh = false } = {}) {
    if (this.inflight) return this.inflight;
    if (!refresh && this.cached && Date.now() - this.cached.at < this.ttl) return this.cached.value;
    this.inflight = Promise.resolve()
      .then(() => this.loadCatalog())
      .then(value => {
        this.cached = { value, at: Date.now() };
        return value;
      })
      .catch(error => {
        this.cached = null;
        throw error;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }
  async validate(pairs) {
    const catalog = await this.catalog({ refresh: true });
    for (const pair of pairs) {
      const clean = modelPair(pair),
        model = catalog.models.find(value => value.id === clean.model);
      if (!model) throw new AppError(`模型 ${clean.model} 当前不可用，请重新选择`);
      if (!model.efforts.includes(clean.effort))
        throw new AppError(`${clean.model} 不支持 ${clean.effort} 推理强度，请重新选择`);
    }
  }
  async saveDefaults(input) {
    const value = { execute: modelPair(input.execute), review: modelPair(input.review) };
    await this.validate(Object.values(value));
    this.repo.saveModelDefaults({ ...value, expectedVersion: input.expectedVersion });
    return this.settings();
  }
  async saveOverrides(input) {
    const definition = this.repo.definition(),
      defaults = this.repo.modelDefaults();
    if (input.agentId !== definition.id) throw new AppError('Agent 不存在', 404);
    const overrides = modelOverrides(input.modelOverrides);
    await this.validate(MODEL_ROLES.map(role => overrides[role] || defaults[role]));
    this.repo.saveDefinition({
      expectedVersion: input.expectedVersion,
      expectedDefaultsVersion: input.expectedDefaultsVersion,
      modelOverrides: overrides,
    });
    return this.settings();
  }
  async saveAgent(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new AppError('Agent 配置无效');
    const { id, role, ...patch } = input;
    const current = this.repo.getAgent(id);
    if (patch.expectedVersion !== undefined && patch.expectedVersion !== current.version)
      throw new AppError('Agent 配置已更新，请刷新后重试', 409);
    if (
      patch.expectedDefaultsVersion !== undefined &&
      patch.expectedDefaultsVersion !== this.repo.modelDefaults().version
    )
      throw new AppError('默认模型配置已更新，请重新读取后保存', 409);
    if (role !== undefined && (typeof role !== 'string' || !role.trim() || role.length > 500))
      throw new AppError('请填写有效的 Agent 职责');
    if (
      (patch.modelMode ?? current.modelMode) === 'override' &&
      ['modelMode', 'model', 'effort'].some(key => Object.hasOwn(patch, key))
    ) {
      const pair = modelPair({
        model: patch.model ?? current.model,
        effort: patch.effort ?? current.effort,
      });
      try {
        await this.validate([pair]);
      } catch (error) {
        if (error.status !== 503) throw error;
      }
    }
    const { db } = this.repo;
    db.exec('SAVEPOINT save_agent_settings');
    try {
      this.repo.saveAgent(id, patch);
      // The directory already reads display fields from this JSON payload.
      if (role !== undefined)
        db.prepare(
          "UPDATE agent_directory SET payload=json_set(payload,'$.role',?) WHERE id=?"
        ).run(role.trim(), id);
      db.exec('RELEASE save_agent_settings');
    } catch (error) {
      db.exec('ROLLBACK TO save_agent_settings; RELEASE save_agent_settings');
      throw error;
    }
    return { agent: this.repo.getAgent(id), agents: this.repo.listAgents() };
  }
  async saveDefinition(input) {
    if (Object.hasOwn(input, 'modelOverrides')) {
      const overrides = modelOverrides(input.modelOverrides),
        defaults = this.repo.modelDefaults();
      await this.validate(MODEL_ROLES.map(role => overrides[role] || defaults[role]));
    }
    if (Object.hasOwn(input, 'model') || Object.hasOwn(input, 'effort')) {
      const current = this.repo.definition(),
        pair = modelPair({
          model: input.model ?? current.model,
          effort: input.effort ?? current.effort,
        });
      await this.validate([pair]);
      input = { ...input, ...pair };
    }
    return this.repo.saveDefinition(input);
  }
}
