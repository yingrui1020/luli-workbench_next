import { createWorkbenchShell } from '../core/workbench-shell.mjs';
import { escape as e, icon, onSearchInput, searchInput } from '../core/ui.mjs';

const modules = [
  { id: 'ontology', name: '本体', icon: 'shapes', sections: [] },
  { id: 'agents', name: 'Agent', icon: 'agent', sections: [] },
  { id: 'duties', name: '项目分工', icon: 'network', sections: [] },
];
const href = id => '#guest=' + id;
const empty = message => '<p class="guest-empty" role="status">' + e(message) + '</p>';
const heading = (title, tools = '', tabs = '') =>
  `<header class="perm-head ${tabs ? '' : 'perm-plain'}"><div class="perm-title"><h1 tabindex="-1">${e(title)}</h1>${tools}</div>${tabs}</header>`;
const body = html =>
  `<div class="perm-body"><div class="guest-paper perm-panel">${html}</div></div>`;
const copy = text => (text ? `<p>${e(text)}</p>` : '');
const search = (placeholder, value = '') =>
  searchInput({ id: 'guest-search', placeholder, value, maxLength: 120 });

function reading(data, state) {
  const summary = state.tab === 'summary' || (!state.tab && data.overview.length);
  const tabs = `<nav class="home-tabs" aria-label="本体内容">
    <button class="perm-tab" type="button" data-tab="summary" ${summary ? 'aria-current="page"' : ''}>综述</button>
    <button class="perm-tab" type="button" data-tab="claims" ${!summary ? 'aria-current="page"' : ''}>已发布知识</button></nav>`;
  if (summary)
    return (
      heading(data.title, '', tabs) +
      body(
        (data.pending
          ? '<p class="guest-notice">综述有内容待核对，请以「已发布知识」中的当前条目为准。</p>'
          : '') +
          data.overview
            .map(
              ({ title, text }) =>
                `<article class="guest-chapter">${title ? `<h2>${e(title)}</h2>` : ''}${copy(text)}</article>`
            )
            .join('') || empty('暂无综述，可切换到「已发布知识」查看条目。')
      )
    );
  const { total, page, limit } = data;
  const pages = Math.ceil(total / limit);
  const controls = `<div class="guest-tools"><form role="search">${search('搜索知识标题或正文', state.q)}<button class="secondary" type="submit">搜索</button></form>
    ${state.q ? '<button class="inline-action" type="button" data-clear>清除搜索</button>' : ''}
    <span class="guest-count" role="status">${state.q ? '找到 ' : '共 '}${total} 条</span></div>`;
  const list = data.items
    .map(
      ({ name, text }) => `<article class="guest-claim"><h2>${e(name)}</h2>${copy(text)}</article>`
    )
    .join('');
  const more =
    pages > 1
      ? `<footer class="guest-pager">
    <button type="button" class="secondary" data-page="${page - 1}" ${page === 1 ? 'disabled' : ''}>上一页</button>
    <span>${page} / ${pages}</span>
    <button type="button" class="secondary" data-page="${page + 1}" ${page === pages ? 'disabled' : ''}>下一页</button></footer>`
      : '';
  return (
    heading(data.title, '', tabs) +
    body(
      controls +
        (list || empty(state.q ? '没有匹配的知识，试试其他关键词。' : '暂无已发布的知识。')) +
        more
    )
  );
}
function agents({ items }) {
  return (
    heading('Agent', `<span class="guest-count">共 ${items.length} 个</span>`) +
    body(
      items
        .map(
          ({ name, role, enabled }) => `<article class="guest-agent">
    ${icon('agent')}<div><h2>${e(name)}</h2>${copy(role || '暂无职责说明')}</div>
    <span class="guest-enabled ${enabled ? 'is-on' : ''}">${enabled ? '已启用' : '未启用'}</span></article>`
        )
        .join('') || empty('暂无可查看的 Agent。')
    )
  );
}
function duties({ books, bookId, sections }) {
  if (!books.length) return heading('项目分工') + body(empty('当前本体还没有关联的项目分工。'));
  const picker = `<select aria-label="选择项目" id="guest-book">${books.map(b => `<option value="${e(b.id)}" ${b.id === bookId ? 'selected' : ''}>${e(b.name)}</option>`).join('')}</select>`;
  const rows = sections
    .map(
      ({ name, path, text, people }) =>
        `<article class="guest-duty">
    <div>${path ? `<span class="guest-path">${e(path)}</span>` : ''}<h2>${e(name)}</h2></div>
    <div>${people.length ? `<dl>${people.map(p => `<div><dt>${e(p.role || '成员')}</dt><dd>${e(p.name)}</dd></div>`).join('')}</dl>` : ''}
    ${copy(text)}</div></article>`
    )
    .join('');
  const tools = `<div class="guest-tools">${search('搜索板块、角色或姓名')}<span class="guest-count" role="status"></span></div>`;
  return (
    heading('项目分工', picker) + body(rows ? tools + rows : empty('本项目暂无已确认的分工。'))
  );
}

// The guest shell never mounts the owner controllers or their editing and material commands.
export function openGuest(attachAccount) {
  const shell = createWorkbenchShell(document.querySelector('#app'), {
    modules,
    hrefFor: href,
    onNavigate(id) {
      location.hash = href(id);
    },
  });
  shell.show('permissions');
  attachAccount(shell);
  document
    .querySelector('.topbar')
    .insertAdjacentHTML('beforeend', '<span class="guest-label">访客 · 只读</span>');
  const root = shell.permissions;
  root.classList.add('guest-page');
  let view, pending;
  const state = { tab: '', page: 1, q: '', bookId: '' };
  function filterDuties(value = '') {
    const q = value.toLocaleLowerCase().trim();
    let count = 0;
    for (const row of root.querySelectorAll('.guest-duty')) {
      row.hidden = !row.textContent.toLocaleLowerCase().includes(q);
      if (!row.hidden) count++;
    }
    const result = root.querySelector('.guest-count');
    if (result)
      result.textContent = count ? (q ? '找到 ' : '共 ') + count + ' 个板块' : '没有匹配的分工';
  }
  async function load(focus = true) {
    pending?.abort();
    const task = (pending = new AbortController());
    const id = view.id;
    const params = new URLSearchParams();
    if (id === 'ontology' && state.tab === 'claims') {
      params.set('page', state.page);
      if (state.q) params.set('q', state.q);
    }
    if (id === 'duties' && state.bookId) params.set('bookId', state.bookId);
    const url = '/team/guest/' + id + (params.size ? '?' + params : '');
    shell.loading('permissions', { module: id });
    shell.update({ module: id, title: view.name }, '<span>' + view.name + '</span>');
    try {
      const res = await fetch(url, {
        cache: 'no-store',
        signal: AbortSignal.any([task.signal, AbortSignal.timeout(20000)]),
      });
      if (!res.ok) throw Error();
      const data = await res.json();
      if (task.signal.aborted) return;
      if (id === 'duties') {
        state.bookId = data.bookId;
        root.innerHTML = duties(data);
        filterDuties();
      } else if (id === 'agents') root.innerHTML = agents(data);
      else root.innerHTML = reading(data, state);
      if (focus) root.querySelector('h1').focus({ preventScroll: true });
      window.scrollTo(0, 0);
    } catch {
      if (task.signal.aborted) return;
      if (id === 'duties') state.bookId = '';
      root.innerHTML =
        heading(view.name) +
        body(
          '<div class="guest-empty"><p role="alert">暂时无法读取，请稍后重试。</p><button class="secondary" type="button" data-retry>重试</button></div>'
        );
    }
  }
  function navigate() {
    const id = new URLSearchParams(location.hash.slice(1)).get('guest');
    const next = modules.find(m => m.id === id) || modules[0];
    if (location.hash !== href(next.id) || location.pathname !== '/')
      history.replaceState(null, '', '/' + href(next.id));
    if (view === next) return;
    const focus = Boolean(view);
    view = next;
    void load(focus);
  }
  function find(q) {
    state.q = q.trim();
    state.page = 1;
    state.tab = 'claims';
    void load();
  }
  root.addEventListener('submit', ev => {
    ev.preventDefault();
    find(root.querySelector('#guest-search').value);
  });
  root.addEventListener('change', ({ target }) => {
    if (target.id === 'guest-book') {
      state.bookId = target.value;
      void load();
    }
  });
  onSearchInput(root, '#guest-search', input => {
    if (view.id === 'duties') filterDuties(input.value);
    if (view.id === 'ontology' && !input.value && state.q) find('');
  });
  root.addEventListener('click', ev => {
    const btn = ev.target.closest('button');
    if (!btn) return;
    if (btn.dataset.tab) {
      state.tab = btn.dataset.tab;
      void load();
    } else if (btn.dataset.page) {
      state.page = Number(btn.dataset.page);
      void load();
    } else if (btn.hasAttribute('data-clear')) find('');
    else if (btn.hasAttribute('data-retry')) void load();
  });
  window.addEventListener('hashchange', navigate);
  navigate();
}
