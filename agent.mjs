// Local agent entry: uses the same write boundary and review queue as the UI.
// Read: node agent.mjs search ops '价格豁免'
// Propose: node agent.mjs propose < proposal.json
// External agents submit suggestions; only the management runtime can apply policy-governed edits.
const base = process.env.LULI_URL || 'http://127.0.0.1:55815';
const [action, ontology = 'ops', query = ''] = process.argv.slice(2);
const get = async path => {
  const r = await fetch(base + path);
  const value = await r.json();
  if (!r.ok) throw Error(value.error);
  return value;
};
let result;
if (action === 'search')
  result = await get(
    `/api/search?ontology=${encodeURIComponent(ontology)}&q=${encodeURIComponent(query)}`
  );
else if (action === 'read')
  result = await get(
    `/api/read?ontology=${encodeURIComponent(ontology)}&section=${encodeURIComponent(query || 'guide')}`
  );
else if (['propose', 'command', 'source'].includes(action)) {
  let input = '';
  for await (const part of process.stdin) input += part;
  const payload = JSON.parse(input);
  if (['propose', 'command'].includes(action)) {
    payload.operationId ||= crypto.randomUUID();
    payload.kind = payload.kind === 'conflict' ? 'conflict' : 'information';
    payload.ontologyId ||= ontology;
    payload.summary ||= payload.reason || '提交业务信息，等待本体管理 Agent 核验';
    payload.record ||= payload.records ? { records: payload.records } : undefined;
  }
  const session = (await get('/api/bootstrap')).session;
  const route = {
    propose: '/api/contributions',
    command: '/api/contributions',
    source: '/api/sources',
  }[action];
  const response = await fetch(base + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Luli-Session': session },
    body: JSON.stringify(payload),
  });
  result = await response.json();
  if (!response.ok) throw Error(result.error);
} else throw Error('可用操作：read、search、propose、command、source');
if (result.session) delete result.session;
console.log(JSON.stringify(result, null, 2));
