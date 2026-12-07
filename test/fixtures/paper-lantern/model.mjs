#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { sources, claimId, objectId, claimTitle, caveat } from './materials.mjs';

let sequence = 0,
  sessionId = '',
  role = '';
const calls = new Map();
const output = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const answer = (id, result) => output({ id, result });
function tool(name, args = {}) {
  const id = 'fixture-' + ++sequence;
  return new Promise((resolve, reject) => {
    calls.set(id, { resolve, reject, name });
    output({ id, method: 'item/tool/call', params: { tool: name, arguments: args, callId: id } });
  });
}
async function extract() {
  const evidence = [];
  for (const spec of sources) {
    const read = await tool('read_source', { sourceId: spec.id });
    assert.equal(read.nextOffset, null, 'fixture fits one page');
    const block = read.items
      .map(item => JSON.parse(item.jsonFragment))
      .find(b => b.id === spec.block);
    assert.ok(block && block.text === spec.text, spec.id);
    assert.ok(read.snapshotId && !JSON.stringify(read.items).includes(caveat));
    evidence.push({
      sourceId: spec.id,
      snapshotId: read.snapshotId,
      blockId: spec.block,
      quote: block.text,
    });
  }
  const entity = {
    id: objectId,
    kind: 'concept',
    ontologyId: 'ops',
    name: '本届纸灯展',
    fields: {},
    evidence: [evidence[0]],
  };
  const claim = {
    id: claimId,
    kind: 'claim',
    claimType: 'fact',
    ontologyId: 'ops',
    name: claimTitle,
    objectId,
    text: '本届纸灯展首轮仅验收东入口，使用的圆形标牌已登记。',
    evidence,
  };
  const saved = await tool('submit_changes', {
    records: [entity, claim],
    reason: '根据选入的说明、验收纪要和登记消息。',
  });
  assert.ok((saved.proposalIds || []).length || JSON.stringify(saved).includes('proposal'));
  await tool('finish', {
    summary: '已核对本届纸灯展的首轮验收和现场登记。',
    sourceCoverage: sources.map(s => ({ sourceId: s.id, summary: s.text })),
  });
}
async function review() {
  const page = await tool('read_candidates', {});
  assert.equal(page.totalRecords, 2);
  assert.equal(page.nextOffset, null);
  const checks = [];
  for (const { proposalId, record } of page.items) {
    for (const e of record.evidence) {
      const data = await tool('read_cited_block', {
        sourceId: e.sourceId,
        snapshotId: e.snapshotId,
        blockId: e.blockId,
      });
      assert.ok(data.original.includes(e.quote));
      assert.ok(!data.original.includes(caveat));
      const spec = sources.find(s => s.id === e.sourceId);
      assert.ok(spec && e.blockId === spec.block && e.quote === spec.text);
    }
    if (record.kind === 'claim')
      assert.equal(record.text, '本届纸灯展首轮仅验收东入口，使用的圆形标牌已登记。');
    checks.push({
      proposalId,
      recordId: record.id,
      fact: record.kind === 'claim' ? record.text : '资料明确记载本届纸灯展及其东入口。',
      anchors: record.evidence.map((e, index) => ({ index, excerpt: e.quote })),
    });
  }
  await tool('record_checks', { checks });
  await tool('submit_review', {
    verdict: 'passed',
    summary: '虚构验收中的记录和逐条原文相符，覆盖范围限于本届展会东入口。',
    checks: ['scope', 'evidence', 'coverage', 'meaning', 'time', 'conflicts'].map(criterion => ({
      criterion,
      status: 'passed',
      reason: '已逐条读取本轮选定版本，并核对标牌、验收和群聊三处原文。',
    })),
  });
}
async function turn(id) {
  output({ method: 'turn/started', params: { threadId: sessionId, turn: { id } } });
  try {
    await (role === 'review' ? review() : extract());
    output({
      method: 'turn/completed',
      params: { threadId: sessionId, turn: { id, status: 'completed' } },
    });
  } catch (e) {
    output({
      method: 'turn/completed',
      params: {
        threadId: sessionId,
        turn: { id, status: 'failed', error: { message: 'fixture ' + role + ' ' + e.message } },
      },
    });
  }
}
const reader = createInterface({ input: process.stdin });
for await (const line of reader) {
  const msg = JSON.parse(line);
  if (!msg.method) {
    const call = calls.get(msg.id);
    if (!call) continue;
    calls.delete(msg.id);
    const payload = JSON.parse(msg.result.contentItems[0].text);
    if (msg.result.success) call.resolve(payload);
    else call.reject(Error(call.name + ' ' + payload.error));
    continue;
  }
  if (msg.id === undefined) continue;
  if (msg.method === 'initialize') answer(msg.id, {});
  else if (msg.method === 'account/read') answer(msg.id, { account: { type: 'chatgpt' } });
  else if (msg.method === 'model/list')
    answer(msg.id, {
      data: [
        {
          id: 'gpt-6.1-sol',
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'max' }],
        },
      ],
      nextCursor: null,
      version: 'fixture-local',
    });
  else if (msg.method === 'config/read') answer(msg.id, { config: {} });
  else if (msg.method === 'thread/name/set') answer(msg.id, {});
  else if (msg.method === 'thread/start') {
    role = msg.params.dynamicTools.some(t => t.name === 'submit_review') ? 'review' : 'extract';
    sessionId = 'fixture-' + role + '-' + randomUUID();
    answer(msg.id, { thread: { id: sessionId }, model: msg.params.model });
  } else if (msg.method === 'turn/start') {
    const id = randomUUID();
    answer(msg.id, { turn: { id } });
    void turn(id);
  } else
    output({
      id: msg.id,
      error: { code: -32601, message: 'Unsupported fixture method ' + msg.method },
    });
}
