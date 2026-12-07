import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';

export class CodexRpc extends EventEmitter {
  constructor({
    cwd,
    bin = process.env.LULI_CODEX_BIN || 'codex',
    args = ['app-server', '--listen', 'stdio://'],
    onTool,
  } = {}) {
    super();
    this.sequence = 0;
    this.pending = new Map();
    this.calls = new Map();
    this.onTool = onTool;
    this.closed = false;
    this.process = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.process.stderr.resume(); // Account diagnostics must never enter a task log.
    this.reader = createInterface({ input: this.process.stdout });
    this.reader.on('line', line => {
      try {
        this.receive(JSON.parse(line));
      } catch {}
    });
    this.process.on('error', () => this.fail(new Error('无法启动 Codex，请检查本机安装')));
    this.process.on('exit', () => this.fail(new Error('Codex 连接已断开，任务进度已保留')));
  }
  send(value) {
    if (this.process.stdin.destroyed) throw Error('Codex 连接已关闭');
    this.process.stdin.write(JSON.stringify(value) + '\n');
  }
  receive(message) {
    if (message.method && message.id !== undefined) {
      if (message.method === 'item/tool/call' && this.onTool) {
        const key = message.params.callId;
        if (!this.calls.has(key))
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
        this.calls.get(key).then(result => {
          if (!this.closed) this.send({ id: message.id, result });
        });
      } else
        this.send({
          id: message.id,
          error: { code: -32601, message: '本任务只使用本体管理工具；其他动作未在该任务中开放' },
        });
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
    this.reader.close();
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

export function transientConnection(error) {
  return (
    error?.status === 503 ||
    /routing discovery (?:failed|timed out)|timeout|timed out|connection reset|connection closed|reconnecting|overloaded|temporarily unavailable|upstream connect|stream disconnected|连接已断开|接口暂未响应|本地资料服务暂不可用|429|502|503|504/i.test(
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
  if (opening >= 2) await new Promise(resolve => waiting.push(resolve));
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
    ephemeral = !threadId,
  } = {}
) {
  if (ephemeral && threadId) throw Error('后台会话只能在当前连接中继续');
  await rpc.initialize();
  const account = await discover(rpc, 'account/read', {});
  if (account.account?.type !== 'chatgpt') throw Error('请先在本机 Codex 登录 ChatGPT 账号');
  const catalog = await listCodexModels(rpc);
  const selected = model
    ? catalog.data?.find(m => m.id === model || m.model === model)
    : catalog.data?.find(m => m.isDefault);
  if (model && !selected) throw Error('配置的模型当前不可用，请调整 Agent 配置');
  if (
    effort &&
    selected &&
    !selected.supportedReasoningEfforts?.some(e => e.reasoningEffort === effort)
  )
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
    modelProvider: 'openai',
    ...(model ? { model } : {}),
    baseInstructions:
      '你是陆离工作台的专用后台业务分析智能体。严格遵守开发者指令，完整理解提供的业务指南与综述，只使用本次提供的业务工具完成任务，不要调用本地代码编辑或无关外部技能。',
    config: {
      web_search: 'disabled',
      forced_login_method: 'chatgpt',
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
  { threadId, prompt, effort, onEvent = () => {}, onStarted = () => {} }
) {
  let turnId = null,
    final = '',
    lastError = null,
    settled = false;
  const done = new Promise((resolve, reject) => {
    const cleanup = () => {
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
      if (m.method === 'turn/started') {
        turnId = p.turn?.id || turnId;
        onStarted(turnId);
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
    rpc
      .request('turn/start', {
        threadId,
        input: [{ type: 'text', text: prompt }],
        ...(effort ? { effort } : {}),
      })
      .then(r => {
        turnId = r.turn.id;
        onStarted(turnId);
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
