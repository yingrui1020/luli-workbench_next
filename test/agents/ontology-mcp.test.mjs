import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';

test(
  'every ontology MCP entry preserves manual scope, readable context and independent outcome metadata',
  { timeout: 30000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'luli-context-mcp-')),
      store = new KnowledgeStore(root);
    store.mutate({
      action: 'upsert',
      operationId: 'seed',
      expectedGeneration: store.publication().generation,
      record: {
        id: 'ops',
        kind: 'ontology',
        name: '测试业务',
        body: '只依据原文',
        constructionMode: 'manual',
      },
    });
    const repo = new AgentRepository(store),
      source = store.saveSource(
        {
          id: 'doc',
          ontologyId: 'ops',
          kind: 'document',
          url: 'https://example.larkoffice.com/docx/manualmcp',
          title: '原始资料',
        },
        {
          source: { id: 'doc' },
          blocks: [{ id: 'b', type: 'paragraph', text: '原始范围' }],
          media: [],
          people: [],
        }
      );
    const registry = new SourceRegistry(store.data);
    registry.setSource({ id: source.id, version: 0, role: 'current' }, { actor: 'human' });
    const run = repo.createRun({
      ontologyId: 'ops',
      sourceIds: ['doc'],
      requestId: 'stopped-run',
      refresh: false,
    });
    repo.updateRun(run.id, { status: 'stopped' });
    store.close();
    const socket = createServer();
    await new Promise(r => socket.listen(0, '127.0.0.1', r));
    const port = socket.address().port;
    await new Promise(r => socket.close(r));
    const app = spawn(process.execPath, ['server.mjs'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        LULI_DATA_ROOT: root,
        LULI_AUTOMATION_DISABLED: '1',
        PORT: String(port),
      },
      stdio: 'ignore',
    });
    let mcp;
    try {
      let ready = false;
      for (let i = 0; i < 100; i++) {
        try {
          if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) {
            ready = true;
            break;
          }
        } catch {}
        await new Promise(r => setTimeout(r, 50));
      }
      assert.ok(ready);
      mcp = spawn(process.execPath, ['mcp-server.mjs'], {
        cwd: process.cwd(),
        env: { ...process.env, LULI_WORKBENCH_PORT: String(port) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      mcp.stderr.resume();
      let sequence = 0;
      const pending = new Map(),
        called = new Set();
      createInterface({ input: mcp.stdout }).on('line', line => {
        const message = JSON.parse(line),
          p = pending.get(message.id);
        if (p) {
          pending.delete(message.id);
          clearTimeout(p.timer);
          message.error ? p.reject(Error(message.error.message)) : p.resolve(message.result);
        }
      });
      const rpc = (method, params = {}) =>
        new Promise((resolve, reject) => {
          const id = ++sequence,
            timer = setTimeout(() => {
              pending.delete(id);
              reject(Error('MCP timeout'));
            }, 8000);
          pending.set(id, { resolve, reject, timer });
          mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
      const call = async (name, args = {}, error = false) => {
        called.add(name);
        const result = await rpc('tools/call', { name, arguments: args }),
          value = JSON.parse(result.content[0].text);
        assert.equal(result.isError === true, error, value.error);
        return value;
      };
      await rpc('initialize', {
        protocolVersion: '2025-11-25',
        clientInfo: { name: 'context-test', version: '1' },
        capabilities: {},
      });
      mcp.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'
      );
      const catalog = (await rpc('tools/list')).tools;
      assert.ok(catalog.every(tool => tool.inputSchema?.type === 'object'));
      const taskSchema = catalog.find(tool => tool.name === 'run_ontology_agent').inputSchema
        .properties;
      assert.equal(taskSchema.knowledgeIds.type, 'array');
      assert.equal(taskSchema.knowledgeGeneration.type, 'integer');
      assert.equal((await call('get_ontology_context')).ontologies[0].id, 'ops');
      const context = await call('get_ontology_context', { ontologyId: 'ops' });
      assert.equal(context.readiness, 'empty');
      assert.equal(context.manual, true);
      assert.equal((await call('list_ontology_agents')).definition.triggers.daily, false);
      const settings = await call('get_agent_model_settings');
      assert.equal(settings.defaults.execute.model, 'gpt-6.1-sol');
      assert.equal(settings.agents[0].modelConfiguration.review.source, 'default');
      const historicalRun = await call('get_ontology_run', { id: run.id });
      assert.equal(historicalRun.configuredModel, 'gpt-6.1-sol');
      assert.deepEqual(historicalRun.knowledgeIds, []);
      await call('control_ontology_run', { id: run.id, action: 'stop' });
      await call('read_ontology', { ontologyId: 'ops', section: 'guide' });
      assert.match(
        (await call('read_ontology_record', { ontologyId: 'ops', id: 'ops' })).jsonFragment,
        /只依据原文/
      );
      await call('read_ontology_source', { ontologyId: 'ops', sourceId: source.id });
      await call(
        'read_ontology_image',
        { ontologyId: 'ops', sourceId: source.id, imageId: 'missing' },
        true
      );
      await call('submit_ontology_information', {
        ontologyId: 'ops',
        operationId: 'suggest',
        kind: 'information',
        summary: '请核对资料中的范围',
      });
      assert.equal(
        (await call('read_ontology', { ontologyId: 'ops', section: 'inbox' })).items.length,
        1
      );
      await call('read_ontology_review', { ontologyId: 'ops' });
      const materials = await call('list_ontology_materials', { ontologyId: 'ops' });
      assert.deepEqual(Object.keys(materials.counts), ['document', 'chat', 'meeting', 'manual']);
      assert.equal(materials.items[0].eligible, true);
      assert.ok(materials.items[0].versionToken);
      const scope = await call('get_ontology_material_scope', { ontologyId: 'ops' });
      await call('set_ontology_material_scope', {
        ontologyId: 'ops',
        sourceIds: [],
        expectedGeneration: scope.generation,
        operationId: 'empty-scope',
      });
      const lead = await call(
        'submit_ontology_organization_lead',
        {
          ontologyId: 'ops',
          bookId: 'company',
          sourceId: source.id,
          snapshotId: source.snapshotId,
          blockId: 'b',
          quote: '原始范围',
          note: '核对新职责',
        },
        true
      );
      assert.match(lead.error, /已选且允许使用的业务原文/);
      assert.deepEqual(
        (await call('get_ontology_context', { ontologyId: 'ops' })).selectedSources,
        []
      );
      await call('run_ontology_agent', { ontologyId: 'ops', requestId: 'empty-rejected' }, true);
      const fresh = await call('list_ontology_materials', { ontologyId: 'ops' });
      assert.equal(fresh.items[0].selected, false);
      const denied = await call(
        'run_ontology_agent',
        {
          ontologyId: 'ops',
          taskType: 'extract',
          instruction: '仅隔离校验，不生成',
          requestId: 'stale-selection',
          materialSelection: [{ sourceId: source.id, versionToken: 'stale-version' }],
          confirmSourceScope: true,
          expectedGeneration: fresh.generation,
        },
        true
      );
      assert.match(denied.error, /版本或可用范围/);
      const unknownKnowledge = await call(
        'run_ontology_agent',
        {
          ontologyId: 'ops',
          taskType: 'maintenance',
          instruction: '仅隔离校验，不生成',
          requestId: 'unknown-knowledge',
          materialSelection: [{ sourceId: source.id, versionToken: fresh.items[0].versionToken }],
          confirmSourceScope: true,
          expectedGeneration: fresh.generation,
          knowledgeIds: ['missing'],
          knowledgeGeneration: fresh.generation,
        },
        true
      );
      assert.match(unknownKnowledge.error, /待核对知识不在当前本体/);
      assert.deepEqual(
        (await call('get_ontology_context', { ontologyId: 'ops' })).selectedSources,
        []
      );
      assert.deepEqual(catalog.map(t => t.name).sort(), [...called].sort());
    } finally {
      for (const child of [mcp, app].filter(Boolean))
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          await once(child, 'exit');
        }
    }
  }
);
