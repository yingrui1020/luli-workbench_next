import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDataService } from '../../src/materials/store/data-service.mjs';
import { documentBasis } from '../../public/projects/project-document-model.mjs';

test(
  'MCP shares catalog decisions and identity rules with the HTTP service',
  { timeout: 20000 },
  async () => {
    const avatar = {
      mime: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    };
    const service = await startDataService({
      root: mkdtempSync(join(tmpdir(), 'luli-catalog-mcp-')),
      codeRoot: process.cwd(),
      automatic: false,
      contactDirectoryOptions: { avatarReader: async () => avatar },
      sourceTitleReader: async row =>
        ({ chat: 'MCP 预览群名称', document: 'MCP 预览文档标题', meeting: 'MCP 预览会议标题' })[
          row.kind
        ],
      collectionExecutors: {
        local: async ({ item }) => ({
          identity: item.source.identity,
          normalized: {
            source: { id: item.sourceId, coverage: { complete: true } },
            blocks: [{ id: 'one', text: '原文内容' }],
          },
        }),
      },
    });
    const address = 'http://127.0.0.1:' + service.port;
    const child = spawn(process.execPath, ['data-mcp.mjs'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        LULI_DATA_SERVICE_URL: address,
        LULI_MATERIAL_ROOT: service.store.root,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stderr.resume();
    const called = new Set();
    let sequence = 0;
    const pending = new Map();
    createInterface({ input: child.stdout }).on('line', line => {
      const message = JSON.parse(line),
        request = pending.get(message.id);
      if (!request) return;
      clearTimeout(request.timer);
      pending.delete(message.id);
      message.error
        ? request.reject(Error(message.error.message))
        : request.resolve(message.result);
    });
    child.on('exit', () => {
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(Error('MCP provider exited'));
      }
      pending.clear();
    });
    const rpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++sequence,
          timer = setTimeout(() => {
            pending.delete(id);
            reject(Error('MCP response timeout'));
          }, 8000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    const call = async (name, args = {}) => {
      called.add(name);
      const result = await rpc('tools/call', { name, arguments: args });
      const value = JSON.parse(result.content[0].text);
      assert.equal(result.isError, true, value.error);
      return value;
    };
    const success = async (name, args = {}) => {
      called.add(name);
      const result = await rpc('tools/call', { name, arguments: args });
      const value = JSON.parse(result.content[0].text);
      assert.notEqual(result.isError, true, value.error);
      return value;
    };
    try {
      await rpc('initialize', {
        protocolVersion: '2025-11-25',
        clientInfo: { name: 'catalog-test', version: '1' },
        capabilities: {},
      });
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'
      );
      const tools = await rpc('tools/list');
      assert.ok(tools.tools.some(tool => tool.name === 'read_catalog_material'));
      assert.ok(tools.tools.some(tool => tool.name === 'register_person'));
      assert.equal(
        tools.tools.some(tool => tool.name === 'verify_identity'),
        false
      );
      const args = {
        requestId: 'mcp-import',
        items: [
          { url: 'https://example.larkoffice.com/docx/One', title: '当期文档' },
          {
            url: 'https://example.larkoffice.com/docx/Pending',
            title: '归属待确认',
            role: 'pending',
          },
        ],
      };
      const imported = await success('import_sources', args),
        again = await success('import_sources', args);
      assert.equal(imported.taskId, again.taskId);
      await service.pipeline.tick();
      assert.equal(
        (await success('get_scoped_collection', { id: imported.taskId })).phase,
        'completed'
      );
      const listed = await success('search_usable_materials');
      assert.equal(listed.total, 1);
      assert.equal(listed.items[0].title, '当期文档');
      const legacy = await success('search_materials');
      assert.equal(legacy.total, listed.total);
      assert.equal(legacy.usageMode, 'active');
      assert.deepEqual(legacy.items, listed.items);
      assert.equal(
        (await success('search_materials', { usage: 'pending' })).items[0].usage,
        'pending'
      );
      const detail = await success('read_catalog_material', { id: listed.items[0].id });
      assert.equal(detail.items[0].snapshotId, listed.items[0].snapshotId);
      const { bookId } = service.orgDirectory.command({
        action: 'create',
        operationId: 'test-roster',
        type: 'project',
        name: '本届保障',
        ontologyId: 'ops',
        knowledgeSourceIds: [listed.items[0].id],
      });
      const anchor = detail.items[0],
        lead = {
          ontologyId: 'ops',
          bookId,
          sourceId: listed.items[0].id,
          snapshotId: anchor.snapshotId,
          blockId: anchor.blockId,
          quote: '原文内容',
          note: '核对承担的事项',
        };
      const pendingLead = await success('submit_organization_lead', lead);
      assert.equal(pendingLead.state, 'pending');
      assert.deepEqual(await success('submit_organization_lead', lead), pendingLead);
      assert.equal(service.orgDirectory.view({ bookId }).items.length, 0);
      assert.match(
        (await call('submit_organization_lead', { ...lead, quote: '原文未提及的分工' })).error,
        /原句/
      );
      const person = await success('register_person', {
        operationId: 'mcp-person',
        name: '人员',
        accounts: [
          {
            provider: 'feishu',
            tenant: 'default',
            scope: 'lark-app:cli_test',
            openId: 'ou_test',
          },
        ],
      });
      assert.equal(person.identityStatus, 'unverified');
      assert.equal((await success('search_people')).total, 1);
      const sources = await success('list_sources'),
        source = sources.items.find(item => item.source.id === listed.items[0].id);
      await success('update_source', {
        id: source.source.id,
        version: source.settings.version,
        purpose: '已更新用途',
      });
      const browser = await (
        await fetch(address + '/materials/api/source-config?id=' + source.source.id)
      ).json();
      assert.equal(browser.settings.purpose, '已更新用途');
      await success('get_source', { id: source.source.id });
      await success('preview_sources', { items: args.items });
      const preview = service.registry.preview.bind(service.registry);
      // New callers remain compatible with a running service that only accepts links.
      service.registry.preview = items => {
        assert.ok(items.every(item => item.url.startsWith('https://')));
        return preview(items);
      };
      const chatPreview = await success('preview_sources', {
        items: [
          { url: 'oc_mcpgroup' },
          { url: 'https://applink.larkoffice.com/client/chat/open?openChatId=oc_mcpgroup' },
        ],
      });
      service.registry.preview = preview;
      assert.equal(chatPreview.items[0].kind, 'chat');
      assert.equal(chatPreview.items[1].repeated, true);
      assert.equal(service.store.sources().length, 2);
      assert.equal(chatPreview.items[0].title, 'MCP 预览群名称');
      assert.equal(chatPreview.items[0].nameLookup.status, 'resolved');
      const mixedPreview = await success('preview_sources', {
        items: [
          { url: 'https://example.larkoffice.com/docx/New' },
          { url: 'https://example.larkoffice.com/minutes/Minute' },
        ],
      });
      assert.deepEqual(
        mixedPreview.items.map(row => row.title),
        ['MCP 预览文档标题', 'MCP 预览会议标题']
      );
      assert.equal(service.store.sources().length, 2);
      const manual = await success('create_manual_material', {
        requestId: 'manual-mcp',
        title: '人工测试资料',
        text: '独立人工材料',
      });
      const policies = await success('list_collection_policies');
      const documentPolicy =
        policies.items?.find(p => p.kind === 'document') ||
        policies.find?.(p => p.kind === 'document');
      await success('update_collection_policy', {
        kind: 'document',
        version: documentPolicy?.version || 1,
        patch: { updateMode: 'manual' },
      });
      await success('read_material', { id: source.source.id });
      await call('read_material_image', { id: source.source.id, imageId: 'missing' });
      await call('check_source_revision', { id: 'missing' });
      await success('backup_materials');
      const task = await success('start_scoped_collection', {
        requestId: 'new-explicit',
        sourceIds: [source.source.id],
      });
      await service.pipeline.tick();
      await success('get_scoped_collection', { id: task.id });
      await success('list_scoped_collections');
      await call('get_collection_diagnostic', { code: 'CHAT-102-000000000000' });
      await call('control_scoped_collection', { id: 'missing', action: 'cancel' });
      await success('list_voice_processing');
      await call('process_meeting_speakers', { sourceId: 'missing' });
      await success('read_material_changes');
      await success('read_person', { id: person.id });
      assert.deepEqual(
        (await success('read_organization_directory', { personId: person.id })).items,
        []
      );
      const directory = service.orgDirectory;
      const edit = (action, values) =>
        directory.command({
          action,
          operationId: 'mcp-document-' + action,
          bookId,
          version: directory.book(bookId).version,
          ...values,
        });
      const { itemId: nodeId } = edit('entry', {
        kind: 'node',
        name: '活动统筹',
        markdown: '原说明。',
      });
      const legacyNode = (await success('read_organization_directory', { bookId, id: nodeId }))
        .item;
      assert.equal(legacyNode.documentMarkdown, '原说明。');
      const markdown =
        '## 线上协作\n\n请先向负责人同步。\n\n**接口人**　[人员](person:' + person.id + ')';
      edit('saveProjectDocument', { id: nodeId, basis: documentBasis(legacyNode, []), markdown });
      const current = await success('read_organization_directory', { bookId, id: nodeId });
      assert.equal(current.item.documentMarkdown, markdown);
      assert.deepEqual(current.items.find(row => row.kind === 'duty').people, [person.id]);
      const history = await success('read_organization_directory', {
        bookId,
        id: nodeId,
        version: legacyNode.version,
      });
      assert.equal(history.itemEdition, 'cited');
      assert.equal(history.item.markdown, '原说明。');
      assert.equal(history.item.documentMarkdown, undefined);
      called.add('read_person_avatar');
      const portrait = await rpc('tools/call', {
        name: 'read_person_avatar',
        arguments: { id: person.id },
      });
      assert.notEqual(portrait.isError, true);
      assert.deepEqual(portrait.content[1], {
        type: 'image',
        mimeType: avatar.mime,
        data: avatar.data,
      });
      const brief = await success('write_material_brief', {
        operationId: 'test-brief',
        id: source.source.id,
        snapshotId: source.source.snapshotId,
        summary: '测试资料的简短总结',
        basis: 'excerpts',
        evidence: [{ blockId: 'one', quote: '原文内容' }],
        execution: {
          provider: 'codex',
          model: 'test-model',
          effort: 'high',
          threadId: 'test-session',
        },
      });
      assert.equal(brief.execution.reported, true);
      assert.equal(brief.execution.effort, 'high');
      assert.deepEqual(tools.tools.map(tool => tool.name).sort(), [...called].sort());
      const error = await call('import_sources', {
        requestId: 'mcp-import',
        items: [{ url: 'https://example.larkoffice.com/docx/Other' }],
      });
      assert.match(error.error, /不同导入内容/);
    } finally {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await once(child, 'exit');
      }
      await service.close();
    }
  }
);
