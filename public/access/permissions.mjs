import { escape as e, icon, showToast } from '../core/ui.mjs';
import { action, inspect, context } from './start.mjs';
import { selection, mountSelection } from './picker.mjs';

const kinds = { document: '飞书文档', chat: '群聊', meeting: '会议纪要' };
const href = tab => '#module=permissions&view=permissions&tab=' + tab;
const date = t =>
  new Date(t).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    dateStyle: 'short',
    timeStyle: 'short',
  });
const btn = (op, title, id = '', style = 'inline-action') =>
  `<button type="button" class="${style}" data-team="${op}" data-id="${e(String(id))}">${title}</button>`;
const status = (label, ok) => `<span class="perm-status ${ok ? 'ok' : 'wait'}">${label}</span>`;
const table = (
  headers,
  rows,
  empty
) => `<div class="perm-panel perm-table"><table class="perm-data"><thead><tr>${headers.map(x => '<th>' + x + '</th>').join('')}</tr></thead>
<tbody>${rows.map(cells => '<tr>' + cells.map(v => '<td>' + v + '</td>').join('') + '</tr>').join('') || `<tr><td class="perm-empty" colspan="${headers.length}">${empty}</td></tr>`}</tbody></table></div>`;
const frame = (
  title,
  body,
  footer
) => `<header><h2 id="team-title">${title}</h2><button type="button" class="icon-only" aria-label="关闭" data-team="close">${icon('close')}</button></header>
<div class="team-content">${body}<p id="team-error" role="alert"></p></div><footer>${footer}</footer>`;
const login = '<a class="inline-action" href="/team/login">重新连接飞书</a>';
function automaticRows(policy, manage) {
  const { schedule, follow } = policy;
  const cadence =
    schedule?.days?.join() === '1,2,3,4,5'
      ? '周一至周五'
      : schedule?.days?.length === 7
        ? '每天'
        : '指定日期';
  const collections =
    '<a class="inline-action" href="#module=materials&view=collections">采集管理</a>';
  const runs =
    '<a class="inline-action" href="#module=agents&view=agents&agentTab=runs">执行记录</a>';
  return [
    [
      '资料自动更新',
      schedule?.enabled ? cadence + ' ' + e(schedule.time) : '默认关闭',
      '按资料中心的计划更新，单项资料可单独设置',
      manage ? collections : '—',
    ],
    [
      'AI 提炼与知识更新',
      follow ? '已开启' : '未开启',
      follow ? '资料更新并核验后，按工作台设置提炼知识' : '资料入库后不会自动发起提炼',
      manage ? runs : '—',
    ],
    [
      '模型额度',
      '工作台配置',
      '飞书授权不包含个人模型额度',
      manage ? '<a class="inline-action" href="#module=agents&view=agents">Agent 管理</a>' : '—',
    ],
  ];
}
function content(tab, { personal, policy, state: u, list, accounts, audit }) {
  if (personal)
    return (
      '<div class="perm-head perm-plain"><h1>授权管理</h1><p class="team-note">当前为个人工作台。已有资料按原设置更新，尚未启用团队飞书登录。</p></div><div class="perm-body">' +
      table(
        ['授权事项', '当前状态', '范围', '操作'],
        [
          ['飞书团队共享', '未启用', '启用后，每位成员单独登录并选择共享资料', '—'],
          [
            '资料使用范围',
            '个人工作台',
            '查看资料库内已登记的来源和使用状态',
            '<a class="inline-action" href="#module=materials&view=library&kind=document">查看资料库</a>',
          ],
          ...automaticRows(policy, true),
        ]
      ) +
      '</div>'
    );
  const mine = list.filter(g => g.mine),
    active = mine.filter(g => !g.closed);
  const pick =
    u.linked && !u.paused ? btn('choose', '选择共享资料', '', 'primary') : u.paused ? '' : login;
  const header = `<div class="perm-head"><div class="perm-title"><h1>授权管理</h1>${pick}</div>
 <nav class="home-tabs">${Object.entries({
   overview: '授权概览',
   mine: '我的共享',
   ...(u.owner && u.access ? { received: '收到的共享', accounts: '工作台账号' } : {}),
   log: '授权记录',
 })
   .map(
     ([key, title]) =>
       `<a class="perm-tab" href="${href(key)}" ${tab === key ? 'aria-current="page"' : ''}>${title}</a>`
   )
   .join('')}</nav></div>`;
  let html;
  const intro = u.paused
    ? '账号已暂停，已共享的资料暂时停止更新。'
    : !u.linked
      ? '请重新连接飞书，恢复资料更新。'
      : u.access
        ? '已共享 ' + active.length + ' 项资料'
        : '选择要共享的资料，确认后即可阅读团队本体。';
  if (tab === 'mine' || tab === 'received') {
    const rows = tab === 'mine' ? mine : list.filter(g => !g.mine);
    html = table(
      ['资料名称', '类型', '共享人', '状态', '授权时间', '操作'],
      rows.map(g => [
        '<strong>' + e(g.title) + '</strong>',
        kinds[g.kind],
        e(g.name),
        g.closed
          ? '已取消 · 保留历史'
          : status(g.available ? (g.saved ? '已入库' : '待入库') : '暂停更新', g.available),
        date(g.created),
        g.closed
          ? date(g.closed) + ' 取消'
          : g.mine
            ? btn('revoke', '取消共享', g.id)
            : '<a class="inline-action" href="#module=materials&view=library&kind=' +
              g.kind +
              '">查看资料库</a>',
      ]),
      '暂无共享记录'
    );
  } else if (tab === 'accounts') {
    html =
      table(
        ['飞书账号', '人员目录', '已选资料', '账号状态', '首次登录', '操作'],
        accounts.map(a => [
          e(a.name) + (a.id === u.id ? '（我）' : ''),
          a.person ? '已关联' : '未关联',
          a.count + ' 项',
          status(
            a.paused
              ? '已暂停'
              : !a.linked
                ? '未连接'
                : a.count || a.id === u.id
                  ? '可访问'
                  : '待共享',
            !a.paused && a.linked && (a.count || a.id === u.id)
          ),
          date(a.created),
          a.id === u.id
            ? '负责人'
            : a.paused
              ? btn('resume', '恢复访问', a.id)
              : btn('pause', '暂停访问', a.id),
        ]),
        '暂无登录账号'
      ) +
      '<p class="perm-caption">只列出登录过工作台的账号。首次登录按飞书身份关联人员目录，未匹配时不会新建人员。</p>';
  } else if (tab === 'log') {
    html =
      table(
        ['操作', '相关账号', '资料名称', '时间'],
        audit.map(row => [e(row.action), e(row.name), e(row.title || '—'), date(row.at)]),
        '暂无授权记录'
      ) + '<p class="perm-caption">显示最近 300 条记录。</p>';
  } else {
    html =
      `<div class="perm-start"><div>${status(u.linked ? '飞书已连接' : '飞书未连接', u.linked)}<h2>${intro}</h2>
    <p>授权长期有效，可随时取消。取消后保留已入库的资料和提炼成果，停止通过这份授权获取更新。</p></div>
    ${u.access && !u.owner ? `<a class="secondary" href="${href('reading')}">阅读团队本体</a>` : ''}</div>` +
      table(
        ['授权事项', '当前状态', '范围', '操作'],
        [
          [
            '飞书账号',
            e(u.name),
            u.person ? '已关联人员目录' : '未关联人员目录',
            btn('disconnect', '断开连接'),
          ],
          ...Object.entries(kinds).map(([k, name]) => {
            const n = active.filter(g => g.kind === k).length;
            return [
              name,
              n ? '已选 ' + n + ' 项' : '未共享',
              k === 'chat' ? '仅同步选中群聊的消息' : '仅同步选中的' + name,
              `<a class="inline-action" href="${href('mine')}">查看共享</a>`,
            ];
          }),
          ...automaticRows(policy, u.owner && u.access),
          [
            '团队本体',
            status(u.access ? '可访问' : '未开放', u.access),
            u.owner ? '负责人可管理资料和知识' : '共享至少一项资料后，可阅读团队已发布的知识',
            u.access
              ? `<a class="inline-action" href="${u.owner ? '#module=ontology&view=guide' : href('reading')}">打开本体</a>`
              : '—',
          ],
        ]
      );
  }
  return header + '<div class="perm-body">' + html + '</div>';
}
function reading(data, offset) {
  return `<div class="perm-head perm-plain"><h1>${e(data.title)}</h1><p>已发布知识 · ${data.total} 条</p></div>
 <div class="perm-body">${data.overview ? '<article class="perm-start"><div><h2>综述</h2><p>' + e(data.overview) + '</p></div></article>' : ''}
 ${data.items.map(item => '<article class="perm-start"><div><h2>' + e(item.name) + '</h2><p>' + e(item.text) + '</p></div></article>').join('') || '<p>暂无已发布的知识。</p>'}
 <div class="team-tools">${offset ? btn('page', '上一页', offset - 50) : ''}${offset + 50 < data.total ? btn('page', '下一页', offset + 50) : ''}</div></div>`;
}
const confirms = {
  revoke: [
    '取消共享',
    '将停止通过这份授权获取新内容。已入库的版本和提炼成果会保留。如果这是你最后一份共享，成员阅读权限也会关闭。',
  ],
  pause: ['暂停访问', '该成员将无法阅读团队本体，其授权的资料暂停更新。'],
  resume: ['恢复访问', '恢复此账号的有效授权和资料更新。'],
  disconnect: [
    '断开飞书连接',
    '将退出当前账号，取消你在工作台的全部共享。已入库的资料、记录和提炼成果会保留。',
  ],
};
export function createPermissions(shell) {
  const container = shell.permissions,
    dialog = document.querySelector('#team-dialog'),
    nav = document.querySelector('#perm-nav');
  let active = false,
    epoch = 0,
    step = 0,
    choice,
    confirm,
    offset = 0;
  const tab = () => new URLSearchParams(location.hash.slice(1)).get('tab') || 'overview';
  async function refresh(reload = false) {
    const id = ++epoch;
    const read = tab() === 'reading' && context().view.access && !context().view.owner;
    const title = read ? '团队本体' : '授权管理';
    nav.toggleAttribute('aria-current', !read);
    if (!read) nav.setAttribute('aria-current', 'page');
    shell.update(
      { module: read ? 'permissions' : 'access', section: tab(), title },
      '<span>' + title + '</span>'
    );
    const path = read ? '/team/reading' + (offset ? '?offset=' + offset : '') : '/team/detail';
    const res = await fetch(path, reload ? { cache: 'reload' } : {});
    if (!res.ok) throw Error('未能加载' + title + '，请重试。');
    const data = await res.json();
    if (active && epoch === id)
      container.innerHTML = read ? reading(data, offset) : content(tab(), data);
  }
  function show(html, picker = false) {
    dialog.classList.toggle('share-picker', picker);
    dialog.innerHTML = html;
    if (!dialog.open) dialog.showModal();
  }
  async function load(types) {
    const current = ++step;

    const more = dialog.querySelector('.share-more');
    if (more) more.textContent = '正在加载资料列表…';
    else show(frame('选择共享资料', '正在加载飞书资料列表…', btn('close', '取消')));
    const result = await Promise.allSettled(
      types.map(kind => action('choices', { kind, cursor: choice.pages[kind]?.cursor }))
    );
    if (current !== step || !active || !dialog.open || dialog.hasAttribute('aria-busy')) return;
    const ids = new Set([...dialog.querySelectorAll('[data-doc]:checked')].map(x => x.dataset.doc));
    result.forEach((r, i) => {
      const kind = types[i];
      if (r.status === 'rejected') {
        choice.pages[kind] = { ...choice.pages[kind], error: r.reason.message };
        return;
      }
      choice.pages[kind] = r.value;
      choice.since = r.value.since;
      for (const row of r.value.rows) {
        choice.docs.push(row);
        if (!row.shared && !row.previous) ids.add(row.id);
      }
    });
    const controls = Object.entries(choice.pages)
      .map(([k, v]) =>
        v.error
          ? e(v.error) + btn('more', '重试' + kinds[k], k)
          : v.cursor
            ? btn('more', '更多' + kinds[k], k)
            : ''
      )
      .join('');
    show(selection(frame, choice, { ids, more: controls }), true);
    mountSelection(dialog);
  }
  async function handle(button) {
    const { team: op, id } = button.dataset;
    if (op === 'close') {
      dialog.close();
      return;
    }
    if (op === 'page') {
      offset = Number(id);
      await refresh();
      window.scrollTo(0, 0);
      return;
    }
    if (op === 'choose') {
      choice = { pages: {}, docs: [] };
      await load(Object.keys(kinds));
      return;
    }
    if (op === 'more') {
      await load([id]);
      return;
    }
    if (Object.hasOwn(confirms, op)) {
      const [title, description] = confirms[op];
      const subject = button.closest('tr')?.cells[0].textContent;
      confirm = { op, id: op === 'revoke' ? Number(id) : id };
      show(
        frame(
          title,
          `<strong>${e(subject || '')}</strong><p>${description}</p>`,
          btn('close', '取消', '', 'secondary') + btn('accept', title, '', 'primary')
        )
      );
      return;
    }
    if (op === 'confirm') {
      const selection = [...dialog.querySelectorAll('[data-doc]:checked')].map(
        el => el.dataset.doc
      );
      if (JSON.stringify(choice.request?.selection) !== JSON.stringify(selection))
        choice.request = { selection, requestId: crypto.randomUUID() };
      await action('share', choice.request);
      showToast('已授权，资料将在后台入库。');
    } else if (op === 'accept') {
      await action(confirm.op, { id: confirm.id });
      if (confirm.op === 'disconnect') return;
    } else return;
    dialog.close();
    if ((await inspect()) && active) await refresh(true);
  }
  async function dispatch(event) {
    const button = event.target.closest('[data-team]');
    if (!button || !active || button.disabled || dialog.hasAttribute('aria-busy')) return;
    button.disabled = true;
    const writing = ['accept', 'confirm'].includes(button.dataset.team);
    if (writing) dialog.setAttribute('aria-busy', 'true');
    try {
      await handle(button);
    } catch (error) {
      if (dialog.open) dialog.querySelector('#team-error').textContent = error.message;
      else showToast(error.message);
    } finally {
      button.disabled = false;
      if (writing) dialog.removeAttribute('aria-busy');
    }
  }
  container.addEventListener('click', dispatch);
  dialog.addEventListener('click', dispatch);
  dialog.addEventListener('cancel', ev => {
    if (dialog.hasAttribute('aria-busy')) ev.preventDefault();
  });
  dialog.addEventListener('close', () => {
    step++;
    choice = null;
    confirm = null;
    dialog.replaceChildren();
  });
  return {
    href: () => href('reading'),
    activate() {
      active = true;
      offset = 0;
      return refresh();
    },
    deactivate() {
      active = false;
      epoch++;
      dialog.close();
      nav.removeAttribute('aria-current');
    },
  };
}
