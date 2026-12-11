import { escape as e, icon, factHint, button } from '../core/ui.mjs';
import { personAvatar } from '../people/person-avatar.mjs';

const meta = text => `<span class="record-meta">${e(text)}</span>`;
const count = n => (Number.isInteger(n) ? n + ' 人' : '');
const labelOf = p => p.name || '姓名未获取';
export function recordFace(p, item, sent = false) {
  const path = p.appearance
    ? 'material/avatar?' +
      new URLSearchParams({ id: item.id, snapshotId: item.snapshotId, appearance: p.appearance })
    : '';
  const hint = labelOf(p) + (sent ? ' · 在这段记录里发过消息' : '');
  return `<span class="record-face">${personAvatar({ ...p, name: p.name || '?' }, { hint, appearancePath: path })}${sent ? `<span class="record-sender" aria-hidden="true">${icon('chat')}</span>` : ''}</span>`;
}
function faces(people, item, compact, { senders = new Set(), missing = 0, role = '成员' } = {}) {
  const max = compact ? 3 : 12,
    visible = people.length === max + 1 && !missing ? people : people.slice(0, max),
    hidden = people.slice(visible.length);
  const unknown = compact ? missing : 0,
    n = hidden.length + unknown;
  const names = hidden.map(p => labelOf(p) + (senders.has(p.key) ? '（发过消息）' : '')).join('、');
  let tip = '';
  if (!compact && hidden.length > 0) {
    tip = `<details class="record-roster-more"><summary class="inline-action">+${hidden.length} 更多</summary><div class="record-roster-expanded">${people.map(p => `<span class="record-roster-member">${recordFace(p, item, senders.has(p.key))}<span>${e(labelOf(p))}${senders.has(p.key) ? '<small>（发过消息）</small>' : ''}</span></span>`).join('')}</div></details>`;
  } else if (unknown) {
    tip = factHint(
      '其余' + role,
      (names ? names + '。另有 ' : '') + unknown + ' 位' + role + '的姓名未获取。',
      '+' + n
    );
  } else if (n) {
    tip = `<span class="record-overflow" tabindex="0" data-tip="${e(names)}" aria-label="${e('其余' + n + '人，' + names)}">+${n}</span>`;
  }
  return `<span class="record-faces"${compact ? ' style="flex-wrap:nowrap"' : ''}>${visible.map(p => recordFace(p, item, !compact && senders.has(p.key))).join('')}${tip}</span>`;
}
const line = (label, body) =>
  `<div class="record-roster-line" role="group" aria-label="${e(label)}">${label ? meta(label) : ''}${body}</div>`;
export const senderKey = () =>
  `<span class="record-chat-key" tabindex="0" data-tip="带气泡的成员在这段记录里发过消息。" aria-label="带气泡的成员在这段记录里发过消息">${icon('chat')}</span>`;
export function recordPeople(item, compact = false) {
  const r = item.roster;
  if (!r) return '';
  let body = '';
  if (item.kind === 'meeting') {
    const unnamed = r.total == null ? 0 : Math.max(0, r.total - r.members.length),
      unresolved = r.unknown.length + unnamed;
    const endpoints = r.rooms
      ? `有 ${r.accounts ?? 0} 个参会账号和 ${r.rooms} 间会议室，实际人数未知。`
      : '';
    const tags = r.pendingLabels ? r.pendingLabels + ' 个平台发言标签还未匹配到姓名。' : '';
    if (!r.spoken.length && !r.silent.length) {
      const total = count(r.total) || (r.rooms ? (r.accounts ?? 0) + ' 个账号' : '');
      const why =
        endpoints || (r.total != null ? '共 ' + count(r.total) + '参会。' : '参会人数未获取。');
      const missing = r.members.length ? '谁发过言还未核实。' : '名单未获取，无法确认谁发过言。';
      const hintLabel = compact && r.members.length ? '' : total;
      body = `<div class="record-roster-line" role="group" aria-label="${e(compact ? '' : '参会')}"${compact ? ' style="flex-wrap:nowrap"' : ''}>${compact ? '' : meta('参会')}${
        faces(r.members, item, compact, { missing: unnamed, role: '参会人' }) +
        (r.total === 0 && !tags
          ? meta('0 人')
          : factHint('参会信息', why + missing + tags, hintLabel))
      }</div>`;
    } else {
      const row = (title, items) =>
        line(
          title,
          items.length
            ? faces(items, item, compact) + (compact ? '' : meta(count(items.length)))
            : meta(unresolved || tags || endpoints ? '—' : '0 人')
        );
      const who = r.unknown
        .filter(p => p.name)
        .map(p => p.name)
        .join('、');
      const note = [
        who && who + '是否发过言还未核实。',
        unnamed && unnamed + ' 位参会人姓名未获取。',
        endpoints,
        tags,
      ]
        .filter(Boolean)
        .join('');
      body = `<div class="record-groups">${row('发言', r.spoken)}${row('未发言', r.silent)}</div>${note || unresolved ? factHint('待核实的参会信息', note || '部分参会人的发言情况未知。', unresolved ? count(unresolved) : r.pendingLabels ? r.pendingLabels + ' 个标签' : '') : ''}`;
    }
    if (item.unresolvedTurns > 0 || r.pendingLabels)
      body += '<span class="record-meta" title="部分发言人尚未全部核实">发言人待核实</span>';
    else if (item.speakerCount === null) body += meta('暂无可统计的发言记录');
  } else {
    const chat = item.kind === 'chat',
      role = chat ? '群成员' : '作者',
      senders = new Set((r.senders || []).map(p => p.key));
    const members = [...r.members].sort(
      (a, b) => Number(senders.has(b.key)) - Number(senders.has(a.key))
    );
    const missing = Math.max(0, (r.total ?? 0) - members.length);
    let content = members.length
      ? faces(members, item, compact, { senders, missing, role })
      : r.total === 0
        ? meta('0 人')
        : factHint(
            role,
            r.total == null ? '人数及名单均未获取。' : '共 ' + count(r.total) + '，姓名未获取。',
            count(r.total)
          );
    if (!compact && members.length) {
      if (r.total != null) content += meta(count(r.total));
      if (missing)
        content += factHint('缺少姓名', missing + ' 位' + role + '的姓名未获取。', count(missing));
      if (chat && members.some(p => senders.has(p.key))) content += senderKey();
    }
    if (chat && r.total == null && !compact) content += meta('成员人数未知');
    body = line(compact ? '' : role, content);
    const others = (r.senders || []).filter(p => !members.some(m => m.key === p.key));
    if (others.length && !compact)
      body += line('仅见于消息', faces(others, item, compact, { senders }));
  }
  return `<div class="record-roster ${compact ? 'compact' : ''} ${item.kind}" aria-label="${item.kind === 'meeting' ? '参会人员' : item.kind === 'chat' ? '群成员' : '作者'}">${body}</div>`;
}
export const ontologyMarks = items =>
  (items || []).map(o => `<span class="badge">${e(o.name)}</span>`).join('');
const runLink = (run, ontology, i) =>
  `<a href="#${e(new URLSearchParams({ module: 'agents', view: 'agents', agentTab: 'runs', ontology, id: run.id }))}">第 ${i} 轮</a>`;
export function relationPanel(detail) {
  const linked = detail.items.filter(o => o.linked || o.runs.length);
  if (!linked.length) return '<p class="materials-row-meta">这条记录尚未关联本体。</p>';
  return `<div class="table-wrap"><table class="materials-table"><thead><tr><th>本体</th><th>提炼记录</th><th>当前引用</th><th>操作</th></tr></thead><tbody>${linked.map(o => `<tr><td>${e(o.name)}${!o.linked ? meta('已取消关联') : ''}</td><td>${o.runs.length ? o.runs.map((r, i) => runLink(r, o.id, o.runs.length - i) + (r.revoked ? '（依据已撤销）' : '')).join(' · ') : '尚未提炼'}</td><td>${o.claims.length} 条知识 · ${o.sections} 段综述</td><td>${o.linked ? button(o.runs.length ? '再次提炼' : '提炼知识', 'extract-record', `data-ontology="${e(o.id)}"`, 'inline-action') : ''}</td></tr>`).join('')}</tbody></table></div>`;
}
const speakerLabel = b =>
  String(
    b.speaker?.name ??
      (typeof b.speaker === 'string' ? b.speaker : null) ??
      b.speakerId ??
      b.speaker_id ??
      b.speaker?.id ??
      '未标注发言人'
  );
function binding(item, b) {
  const rows = item.speakerBindings || [],
    id = String(b.speakerId ?? b.speaker_id ?? b.speaker?.id ?? b.speaker ?? '');
  return rows.find(r => r.segmentId === b.id) || rows.find(r => r.label === id && !r.segmentId);
}
export function meetingTurns(item, blocks, target, stamp) {
  const groups = [];
  for (const b of blocks) {
    const who = binding(item, b),
      key = who?.personId ?? b.speakerId ?? b.speaker_id ?? b.speaker?.id ?? b.speaker,
      group = groups.at(-1),
      prev = group?.blocks.at(-1);
    if (
      key != null &&
      group?.key === key &&
      b.chapter === prev.chapter &&
      b.startMs >= prev.startMs &&
      b.startMs - prev.startMs <= 45000
    )
      group.blocks.push(b);
    else groups.push({ who, key, blocks: [b] });
  }
  return groups
    .map(({ who, blocks: parts }) => {
      const first = parts[0],
        p = who && item.roster?.spoken?.find(p => p.id === who.personId),
        name = who?.personName || speakerLabel(first);
      const desc =
        name === '未标注发言人'
          ? '原文没有标注发言人。'
          : `${name}：平台标注的发言人还未匹配到姓名。`;
      const byline = p
        ? recordFace(p, item) +
          `<span class="record-speaker-name" title="${e(name)}">${e(name)}</span>`
        : `<button type="button" class="fact-hint record-byline-hint" title="${e(name)}" data-tip="${e(desc)}" aria-label="${e(name + '，发言人身份')}"><span class="fact-hint-text">${e(name)}</span><span class="fact-hint-mark" aria-hidden="true">?</span></button>`;
      const time = Number.isFinite(first.startMs) ? stamp(first.startMs) : '—';
      const clock =
        Number.isFinite(first.startMs) && item.recording === 'acquired'
          ? button(
              time,
              'seek',
              `data-ms="${first.startMs}" aria-label="播放 ${time} 附近录音"`,
              'inline-action'
            )
          : e(time);
      return `<div class="catalog-transcript record-turn"><time>${clock}</time><span class="record-byline">${byline}</span><p>${parts.map((b, i) => `<span data-block="${e(b.id)}" class="record-fragment${target === b.id ? ' is-target' : ''}" tabindex="-1" title="${e(stamp(b.startMs) + ' · ' + name)}">${i && target === b.id ? meta(stamp(b.startMs)) : ''}${e(b.text)}</span>`).join(' ')}</p></div>`;
    })
    .join('');
}
