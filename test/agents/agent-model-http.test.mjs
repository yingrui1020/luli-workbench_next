import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';

test(
  'model settings HTTP saves are session protected, versioned, validated and durable',
  { timeout: 30000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'luli-model-http-')),
      fake = join(root, 'fake-codex'),
      calls = join(root, 'rpc-methods');
    writeFileSync(
      fake,
      `#!${process.execPath}
const {createInterface}=require('node:readline'),{appendFileSync}=require('node:fs');
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;appendFileSync(${JSON.stringify(calls)},m.method+'\\n');let result={};if(m.method==='account/read')result={account:{type:'chatgpt'}};else if(m.method==='model/list')result={data:[{id:'test-exec',supportedReasoningEfforts:[{reasoningEffort:'high'}]},{id:'test-review',supportedReasoningEfforts:[{reasoningEffort:'max'}]}]};else if(m.method!=='initialize')throw Error('No model execution allowed in this test');process.stdout.write(JSON.stringify({id:m.id,result})+'\\n');});`,
      { mode: 0o755 }
    );
    const socket = createServer();
    await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    const env = {
      ...process.env,
      LULI_DATA_ROOT: join(root, 'store'),
      LULI_AUTOMATION_DISABLED: '1',
      LULI_CODEX_BIN: fake,
      PORT: String(port),
    };
    let child;
    const base = `http://127.0.0.1:${port}`;
    async function start() {
      child = spawn(process.execPath, ['server.mjs'], { cwd: process.cwd(), env, stdio: 'ignore' });
      for (let i = 0; i < 100; i++) {
        try {
          if ((await fetch(base + '/api/health')).ok) return;
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw Error('Server not ready');
    }
    async function stop() {
      const done = once(child, 'exit');
      child.kill('SIGTERM');
      await done;
      child = null;
    }
    try {
      await start();
      const boot = await (await fetch(base + '/api/bootstrap')).json(),
        headers = { 'Content-Type': 'application/json', 'X-Luli-Session': boot.session };
      const request = (path, value, custom = headers) =>
        fetch(base + path, { method: 'POST', headers: custom, body: JSON.stringify(value) });
      const saved = await (await fetch(base + '/api/agent/models')).json();
      assert.equal(saved.defaults.version, 1);
      const input = {
        expectedVersion: 1,
        execute: { model: 'test-exec', effort: 'high' },
        review: { model: 'test-review', effort: 'max' },
      };
      assert.equal(
        (await request('/api/agent/models/defaults', input, { 'Content-Type': 'application/json' }))
          .status,
        403
      );
      assert.equal(
        (
          await request('/api/agent/models/defaults', input, {
            ...headers,
            Origin: 'https://other.invalid',
          })
        ).status,
        403
      );
      assert.equal(
        (
          await request('/api/agent/models/defaults', {
            ...input,
            execute: { model: 'test-exec', effort: 'ultra' },
          })
        ).status,
        400
      );
      const result = await request('/api/agent/models/defaults', input);
      assert.equal(result.status, 200);
      const values = await result.json();
      assert.equal(values.defaults.version, 2);
      assert.equal(values.agents[0].reviewModel, 'test-review');
      assert.equal((await request('/api/agent/models/defaults', input)).status, 409);
      const override = {
        agentId: 'ontology-manager',
        expectedVersion: 1,
        expectedDefaultsVersion: 2,
        modelOverrides: { execute: null, review: { model: 'test-exec', effort: 'high' } },
      };
      assert.equal((await request('/api/agent/models/overrides', override)).status, 200);
      assert.equal((await request('/api/agent/models/overrides', override)).status, 409);
      const effective = await (await fetch(base + '/api/agent')).json();
      assert.equal(effective.definition.reviewModel, 'test-exec');
      assert.equal(effective.definition.modelConfiguration.execute.source, 'default');
      for (const module of [
        'agents/agent-model-settings',
        'agents/agent-detail',
        'agents/agent-task-dialog',
        'materials/extraction-dialog',
      ])
        assert.equal((await fetch(base + '/' + module + '.mjs')).status, 200);
      await stop();
      await start();
      const after = await (await fetch(base + '/api/agent/models')).json();
      assert.equal(after.defaults.version, 2);
      assert.equal(after.agents[0].modelConfiguration.review.source, 'override');
      assert.ok(
        readFileSync(calls, 'utf8')
          .split('\n')
          .filter(Boolean)
          .every(method => ['initialize', 'account/read', 'model/list'].includes(method))
      );
    } finally {
      if (child) await stop();
    }
  }
);
