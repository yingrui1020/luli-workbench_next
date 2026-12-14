import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

const STANDARD_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export const DEFAULT_CODEX_PROVIDER = Object.freeze({
  id: 'chatgpt',
  label: 'ChatGPT 订阅',
  authMode: 'chatgpt',
  modelProvider: 'openai',
  forcedLoginMethod: 'chatgpt',
  codexHome: null,
  modelPrefix: '',
  defaultEfforts: null,
  enabled: true,
});

let extraProviders = [];
let exclusiveProvider = null;
const knownProviderModels = new Map();

function expandHomePath(rawPath, baseDir = process.cwd()) {
  const text = String(rawPath || '').trim();
  if (!text) return null;
  if (text === '~') return homedir();
  if (text.startsWith('~/')) return resolve(homedir(), text.slice(2));
  return resolve(baseDir, text);
}

function normalizeProvider(entry, baseDir) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  if (entry.enabled === false) return null;
  const id = String(entry.id || '').trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(id) || id.toLowerCase() === 'chatgpt') return null;
  const codexHome = expandHomePath(entry.codexHome, baseDir);
  if (!codexHome) return null;
  const authMode = entry.authMode === 'chatgpt' ? 'chatgpt' : 'custom';
  const modelProvider =
    typeof entry.modelProvider === 'string' && entry.modelProvider.trim()
      ? entry.modelProvider.trim()
      : null;
  const modelPrefix =
    typeof entry.modelPrefix === 'string' && entry.modelPrefix.trim()
      ? entry.modelPrefix.trim()
      : '';
  const defaultEfforts = Array.isArray(entry.defaultEfforts)
    ? [
        ...new Set(
          entry.defaultEfforts
            .map(item => String(item || '').trim())
            .filter(item => STANDARD_EFFORTS.includes(item))
        ),
      ]
    : null;
  return Object.freeze({
    id,
    label: String(entry.label || id).trim() || id,
    authMode,
    modelProvider,
    forcedLoginMethod: authMode === 'chatgpt' ? 'chatgpt' : null,
    codexHome,
    modelPrefix,
    defaultEfforts: defaultEfforts?.length ? Object.freeze(defaultEfforts) : null,
    enabled: true,
  });
}

export function configureCodexProviders(list = [], { baseDir = process.cwd(), only = null } = {}) {
  const seen = new Set([DEFAULT_CODEX_PROVIDER.id]);
  const next = [];
  for (const item of Array.isArray(list) ? list : []) {
    const normalized = normalizeProvider(item, baseDir);
    if (!normalized || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    next.push(normalized);
  }
  const selected = next.find(item => item.id === only);
  if (
    only !== null &&
    (!selected?.modelPrefix || !selected.modelProvider || selected.authMode !== 'custom')
  )
    throw Error('指定的唯一模型服务不可用，请检查服务名称、模型前缀和独立配置目录');
  exclusiveProvider = selected || null;
  knownProviderModels.clear();
  extraProviders = selected ? [selected] : next;
  return configuredCodexProviders();
}

export function configuredCodexProviders() {
  return exclusiveProvider ? [exclusiveProvider] : [DEFAULT_CODEX_PROVIDER, ...extraProviders];
}

export function allowedModel(model) {
  return (
    !exclusiveProvider ||
    (typeof model === 'string' && model.startsWith(exclusiveProvider.modelPrefix))
  );
}

export function registerProviderModels(providerId, modelIds = []) {
  if (!providerId || providerId === DEFAULT_CODEX_PROVIDER.id) return;
  const next = new Set();
  for (const id of modelIds) {
    if (typeof id === 'string' && id.trim()) next.add(id.trim());
  }
  knownProviderModels.set(providerId, next);
}

export function resolveCodexProvider(model) {
  if (!allowedModel(model)) throw Error('当前工作台只允许使用指定模型服务，请检查模型设置');
  if (exclusiveProvider) return exclusiveProvider;
  const id = typeof model === 'string' ? model.trim() : '';
  if (!id || !extraProviders.length) return DEFAULT_CODEX_PROVIDER;
  for (const provider of extraProviders) {
    if (provider.modelPrefix && id.startsWith(provider.modelPrefix)) return provider;
  }
  for (const provider of extraProviders) {
    if (knownProviderModels.get(provider.id)?.has(id)) return provider;
  }
  return DEFAULT_CODEX_PROVIDER;
}

export class CodexRpc extends EventEmitter {
  constructor({
    cwd,
    bin = process.env.LULI_CODEX_BIN || 'codex',
    args = ['app-server', '--listen', 'stdio://'],
    env = null,
    codexHome = null,
    onTool,
  } = {}) {
    super();
    this.cwd = cwd;
    this.bin = bin;
    this.args = args;
    this.customEnv = env;
    this.codexHome = codexHome;
    this.sequence = 0;
    this.pending = new Map();
    this.calls = new Map();
    this.onTool = onTool;
    this.closed = false;
    this.process = null;
    this.reader = null;
  }
  configureProvider(provider) {
    if (this.process || this.closed || this.codexHome) return;
    if (provider?.codexHome) this.codexHome = provider.codexHome;
  }
  #ensureStarted() {
    if (this.process) return;
    if (this.closed) throw Error('Codex 连接已关闭');
    const spawnEnv = this.customEnv
      ? { ...this.customEnv, ...(this.codexHome ? { CODEX_HOME: this.codexHome } : {}) }
      : this.codexHome
        ? { ...process.env, CODEX_HOME: this.codexHome }
        : process.env;
    this.process = spawn(this.bin, this.args, {
      cwd: this.cwd,
      env: spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.process.stderr.resume(); // Account diagnostics must never enter a task log.
    this.reader = createInterface({ input: this.process.stdout });
    this.reader.on('line', line => {
      try {
        this.receive(JSON.parse(line));
      } catch {}
    });
    this.process.stdin.on('error', () => this.fail(new Error('Codex 连接已断开，任务进度已保留')));
    this.process.on('error', () => this.fail(new Error('无法启动 Codex，请检查本机安装')));
    this.process.on('exit', () => this.fail(new Error('Codex 连接已断开，任务进度已保留')));
  }
  send(value) {
    this.#ensureStarted();
    if (this.process.stdin.destroyed || !this.process.stdin.writable)
      throw Error('Codex 连接已关闭');
    this.process.stdin.write(JSON.stringify(value) + '\n');
  }
  receive(message) {
    if (message.method && message.id !== undefined) {
      if (message.method === 'item/tool/call' && this.onTool) {
        const key = message.params.callId;
        if (!this.calls.has(key)) {
          this.emit('toolActivity', message.params);
          this.calls.set(
            key,
            Promise.resolve()
              .then(() => this.onTool(message.params))
              .then(value =>
                value?.contentItems
                  ? value
                  : {
                      success: true,
                      contentItems: [{ type: 'inputText', text: JSON.stringify(value) }],
                    }
              )
              .catch(error => ({
                success: false,
                contentItems: [
                  { type: 'inputText', text: JSON.stringify({ error: error.message }) },
                ],
              }))
          );
        }
        this.calls.get(key).then(result => {
          if (!this.closed) {
            try {
              this.send({ id: message.id, result });
            } catch {}
          }
        });
      } else {
        try {
          this.send({
            id: message.id,
            error: {
              code: -32601,
              message: '本任务只使用本体管理工具；其他动作未在该任务中开放',
            },
          });
        } catch {}
      }
    } else if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error)
        pending.reject(
          Object.assign(Error(message.error.message || 'Codex 请求失败'), {
            code: message.error.code,
          })
        );
      else pending.resolve(message.result);
    } else this.emit('event', message);
  }
  request(method, params = {}, timeout = 45000) {
    if (this.closed) return Promise.reject(Error('Codex 连接已关闭'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error(`Codex 接口暂未响应：${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }
  async initialize() {
    const info = await this.request('initialize', {
      clientInfo: { name: 'luli_workbench', title: '陆离工作台', version: '0.3.0' },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: 'initialized' });
    return info;
  }
  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    this.emit('disconnected', error);
  }
  async close() {
    if (!this.closed) this.fail(Error('Codex 连接已结束'));
    this.reader?.close();
    if (!this.process) return;
    this.process.stdin.end();
    if (this.process.exitCode === null) {
      const timer = setTimeout(() => this.process.kill('SIGTERM'), 1500);
      await new Promise(resolve => {
        this.process.once('exit', resolve);
        setTimeout(resolve, 2000).unref();
      });
      clearTimeout(timer);
    }
  }
}

export function isRateLimitError(error) {
  return (
    error?.status === 429 ||
    /\b429\b|rate[_\s-]?limit|too many requests|quota exceeded|concurrency limit|overloaded|限流|请求过于频繁|并发超限/i.test(
      String(error?.message || error)
    )
  );
}

export function transientConnection(error) {
  return (
    [502, 503, 504].includes(error?.status) ||
    isRateLimitError(error) ||
    /routing discovery (?:failed|timed out)|timeout|timed out|connection reset|connection closed|reconnecting|overloaded|temporarily unavailable|upstream connect|stream disconnected|连接已断开|接口暂未响应|资料服务(?:暂不可用|响应中断|未返回有效版本清单)|429|502|503|504/i.test(
      String(error?.message || error)
    )
  );
}

async function discover(rpc, method, params) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rpc.request(method, params);
    } catch (error) {
      if (attempt >= 2 || rpc.closed || !transientConnection(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 900 + Math.random() * 400));
    }
  }
}

let opening = 0;
const waiting = [];
export async function openOntologyThread(rpc, options) {
  if (opening >= 4) await new Promise(resolve => waiting.push(resolve));
  else opening++;
  try {
    return await openCodexThread(rpc, { ...options, ephemeral: true });
  } finally {
    const next = waiting.shift();
    if (next) next();
    else opening--;
  }
}

export async function listCodexModels(rpc) {
  const data = [],
    seen = new Set();
  let cursor = null,
    version = null;
  do {
    const page = await discover(rpc, 'model/list', cursor ? { cursor } : {});
    data.push(...(page.data || []));
    version ||= page.version || null;
    cursor = page.nextCursor || null;
    if (cursor && seen.has(cursor)) throw Error('模型列表分页异常');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return { data, version };
}

export async function openCodexThread(
  rpc,
  {
    cwd,
    threadId,
    title,
    instructions,
    tools = [],
    model = null,
    effort = null,
    provider = null,
    ephemeral = !threadId,
  } = {}
) {
  if (ephemeral && threadId) throw Error('后台会话只能在当前连接中继续');
  const route = exclusiveProvider
    ? resolveCodexProvider(model)
    : provider || resolveCodexProvider(model);
  if (
    exclusiveProvider &&
    ((provider && provider !== route) || (rpc.codexHome && rpc.codexHome !== route.codexHome))
  )
    throw Error('当前工作台不允许切换模型服务');
  rpc.configureProvider?.(route);
  await rpc.initialize();
  if (route.authMode === 'chatgpt') {
    const account = await discover(rpc, 'account/read', {});
    if (account.account?.type !== 'chatgpt') throw Error('请先在本机 Codex 登录 ChatGPT 账号');
  }
  const catalog = await listCodexModels(rpc);
  const selected = model
    ? catalog.data?.find(m => m.id === model || m.model === model)
    : catalog.data?.find(m => m.isDefault);
  if (model && !selected) throw Error('配置的模型当前不可用，请调整 Agent 配置');
  const declaredEfforts = (selected?.supportedReasoningEfforts || [])
    .map(entry => entry?.reasoningEffort)
    .filter(Boolean);
  const allowedEfforts = declaredEfforts.length
    ? declaredEfforts
    : route.authMode === 'chatgpt'
      ? []
      : route.defaultEfforts || STANDARD_EFFORTS;
  if (effort && selected && !allowedEfforts.includes(effort))
    throw Error('当前模型不支持配置的推理强度');
  const settings = await discover(rpc, 'config/read', { includeLayers: false });
  const disabledServers = Object.fromEntries(
    Object.keys(settings.config?.mcp_servers || {}).map(name => [
      `mcp_servers.${name}.enabled`,
      false,
    ])
  );
  let disabledSkills = [];
  try {
    const skillList = await rpc.request('skills/list', cwd ? { cwds: [cwd] } : {});
    const discovered = (skillList?.data || []).flatMap(entry => entry.skills || []);
    disabledSkills = discovered.filter(s => s?.path).map(s => ({ path: s.path, enabled: false }));
  } catch {}
  const params = {
    cwd,
    sandbox: 'read-only',
    approvalPolicy: 'never',
    ...(route.modelProvider ? { modelProvider: route.modelProvider } : {}),
    ...(model ? { model } : {}),
    baseInstructions:
      '你是陆离工作台的专用后台业务分析智能体。严格遵守开发者指令，完整理解提供的业务指南与综述，只使用本次提供的业务工具完成任务，不要调用本地代码编辑或无关外部技能。',
    config: {
      web_search: 'disabled',
      ...(route.forcedLoginMethod ? { forced_login_method: route.forcedLoginMethod } : {}),
      project_doc_max_bytes: 0,
      include_collaboration_mode_instructions: false,
      include_permissions_instructions: false,
      include_apps_instructions: false,
      include_environment_context: false,
      features: {
        multi_agent: false,
        tool_suggest: false,
        remote_plugin: false,
        memories: false,
      },
      ...(disabledSkills.length ? { skills: { config: disabledSkills } } : {}),
      ...disabledServers,
    },
    developerInstructions: instructions,
  };
  const result = threadId
    ? await rpc.request('thread/resume', { ...params, threadId, excludeTurns: true })
    : await rpc.request('thread/start', {
        ...params,
        ephemeral,
        serviceName: 'luli_workbench',
        environments: [],
        dynamicTools: tools,
      });
  if (title && !threadId && !ephemeral)
    await rpc.request('thread/name/set', { threadId: result.thread.id, name: title });
  return {
    threadId: result.thread.id,
    model: result.model,
    effort: effort || result.reasoningEffort,
    cliVersion: catalog.version || null,
  };
}

export function executeCodexTurn(
  rpc,
  {
    threadId,
    prompt,
    effort,
    onEvent = () => {},
    onStarted = () => {},
    onProgress = () => {},
    idleMs = 0,
  }
) {
  let turnId = null,
    final = '',
    lastError = null,
    settled = false;
  const done = new Promise((resolve, reject) => {
    let timer,
      reported = 0;
    const progress = p => {
      if (
        !idleMs ||
        settled ||
        !turnId ||
        (p.threadId && p.threadId !== threadId) ||
        (p.turnId && p.turnId !== turnId)
      )
        return;
      onProgress();
      clearTimeout(timer);
      timer = setTimeout(() => {
        finish(
          Object.assign(Error('模型连续 ' + Math.round(idleMs / 60000) + ' 分钟无进展'), {
            code: 'TURN_IDLE',
            status: 504,
          })
        );
      }, idleMs);
      timer.unref?.();
    };
    const cleanup = () => {
      clearTimeout(timer);
      rpc.off('toolActivity', progress);
      rpc.off('event', event);
      rpc.off('disconnected', disconnected);
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      error ? reject(error) : resolve(value);
    };
    const disconnected = e => finish(e);
    const event = m => {
      const p = m.params || {};
      if (p.threadId && p.threadId !== threadId) return;
      if (p.turnId && turnId && p.turnId !== turnId) return;
      if (idleMs && turnId && p.turn?.id && p.turn.id !== turnId) return;
      if (m.method === 'turn/started') {
        turnId = p.turn?.id || turnId;
        onStarted(turnId);
        progress(p);
      }
      // Ignore connection heartbeats, rate-limit notices and repeated usage totals.
      if (idleMs && (p.threadId === threadId || (turnId && p.turnId === turnId))) {
        if (m.method?.startsWith('item/') && (p.item || p.delta)) progress(p);
        const total = p.tokenUsage?.total?.totalTokens;
        if (m.method === 'thread/tokenUsage/updated' && total > reported) {
          reported = total;
          progress(p);
        }
      }
      if (m.method === 'item/completed' && p.item?.type === 'agentMessage')
        final = p.item.text || final;
      if (m.method === 'error') lastError = p.error?.message || '模型调用未完成';
      onEvent(m);
      if (m.method === 'turn/completed') {
        if (turnId && p.turn?.id !== turnId) return;
        if (p.turn?.status === 'completed')
          finish(null, { threadId, turnId: p.turn.id, text: final });
        else
          finish(
            Object.assign(
              Error(
                p.turn?.error?.message ||
                  lastError ||
                  (p.turn?.status === 'interrupted' ? '任务已停止' : '模型调用未完成')
              ),
              { interrupted: p.turn?.status === 'interrupted' }
            )
          );
      }
    };
    rpc.on('event', event);
    rpc.on('disconnected', disconnected);
    if (idleMs) rpc.on('toolActivity', progress);
    rpc
      .request('turn/start', {
        threadId,
        input: [{ type: 'text', text: prompt }],
        ...(effort ? { effort } : {}),
      })
      .then(r => {
        if (settled) return;
        turnId = r.turn.id;
        onStarted(turnId);
        progress({ threadId, turnId });
      })
      .catch(e => finish(e));
  });
  return {
    done,
    interrupt: () =>
      turnId ? rpc.request('turn/interrupt', { threadId, turnId }) : Promise.resolve(),
    steer: text => {
      if (!turnId) throw Error('任务正在连接，稍后可补充指令');
      return rpc.request('turn/steer', {
        threadId,
        expectedTurnId: turnId,
        input: [{ type: 'text', text }],
      });
    },
  };
}
