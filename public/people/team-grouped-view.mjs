import { escape as e } from '../core/ui.mjs';
import { indexExploration } from '../ontology/exploration-relations.mjs';
import { mountRelationCanvas } from '../ontology/relation-canvas.mjs';
import { dutyTitle, peopleInTeams, teamRows } from './team-graph-model.mjs';
import { portrait } from './graph-portraits.mjs';

const MAX_SEED_FONT_PX = 16;

function polishSeedNode(host) {
  const seed = host.querySelector('.node.seed');
  const name = seed?.querySelector('.name');
  if (!seed || !name) return;
  const inlineSize = Number.parseFloat(name.style.fontSize);
  if (inlineSize > MAX_SEED_FONT_PX) name.style.fontSize = MAX_SEED_FONT_PX + 'px';
  if (seed.dataset.seedSized) return;
  seed.dataset.seedSized = '1';
  const curW = Number.parseFloat(seed.style.width);
  const curLeft = Number.parseFloat(seed.style.left);
  const ctx = document.createElement('canvas').getContext('2d');
  if (ctx && Number.isFinite(curW) && Number.isFinite(curLeft)) {
    ctx.font = `600 ${MAX_SEED_FONT_PX}px ` + getComputedStyle(host).fontFamily;
    const neededW = Math.ceil(ctx.measureText(name.textContent || '').width) + 56;
    if (neededW > curW && neededW <= 320) {
      seed.style.width = neededW + 'px';
      seed.style.left = curLeft - (neededW - curW) / 2 + 'px';
    }
  }
  const curH = Number.parseFloat(seed.style.height);
  const curTop = Number.parseFloat(seed.style.top);
  if (Number.isFinite(curH) && Number.isFinite(curTop) && name.scrollHeight + 12 > curH) {
    const neededH = Math.ceil(name.scrollHeight + 12);
    seed.style.height = neededH + 'px';
    seed.style.top = curTop - (neededH - curH) / 2 + 'px';
  }
}

// Start a two-business comparison on parallel branches. After opening, the released canvas owns positions and pins.
function comparisonScene(host, graph, config, cards) {
  const teams = config.comparedTeams;
  if (config.branchState || teams?.length !== 2 || teams.some(id => !graph.nodes.has(id)))
    return config;
  const positions = {},
    gap = Math.max(108, Math.min(185, (host.clientWidth - 58) / 4));
  positions[graph.root] = { x: 0, y: 0 };
  teams.forEach((id, i) => {
    positions[id] = { x: i ? gap : -gap, y: 86 };
  });
  for (const team of teams) {
    let top = 144;
    for (const card of cards.values())
      if (card.team === team) {
        positions[card.id] = { x: positions[team].x, y: top + card.height / 2 };
        top += card.height + 22;
      }
  }
  return {
    ...config,
    positions,
    viewport: {
      zoom: 1,
      pan: { x: host.clientWidth / 2, y: Math.max(48, host.clientHeight / 2 - 43) },
    },
    branchState: { layoutVersion: 2, expanded: [graph.root] },
  };
}

// One visual card represents one recorded duty; the directory still owns its people and version.
export function mountGroupedTeams(host, graph, config, notify) {
  const teams = [...graph.assignments.keys()],
    scope = peopleInTeams(graph, teams);
  const cards = new Map(),
    edges = graph.edges.filter(edge => !edge.personId);
  const nodes = new Map(
    [...graph.nodes].filter(
      ([, n]) => n.kind !== 'person' || edges.some(edge => edge.from === n.id || edge.to === n.id)
    )
  );
  for (const team of teams) {
    const count = peopleInTeams(graph, [team]).byPerson.size;
    if (count)
      nodes.set(team, { ...nodes.get(team), name: nodes.get(team).name + ' · ' + count + ' 人' });
  }
  let canvas,
    scene,
    member = null;
  function contents(card) {
    const shown = card.people.slice(0, 6);
    const names = shown
      .map(
        p =>
          '<button type="button" class="person-link roster-member" data-member="' +
          e(p.id) +
          '" aria-pressed="false"' +
          (scope.byPerson.get(p.id)?.size > 1
            ? ' title="在多个板块承担分工" aria-description="在多个板块承担分工"'
            : '') +
          '>' +
          portrait(graph.nodes.get(p.id)?.person, p.name) +
          e(p.name) +
          '</button>'
      )
      .join('');
    const more =
      card.people.length > shown.length
        ? '<button type="button" class="inline-action" data-roster-heading>另 ' +
          (card.people.length - shown.length) +
          ' 人</button>'
        : '';
    return (
      '<div class="roster-card-content"><button type="button" class="roster-duty-heading" data-roster-heading>' +
      e(card.title) +
      '</button>' +
      '<div class="roster-member-list">' +
      (names || '<span class="small muted">承担人待补充</span>') +
      more +
      '</div></div>'
    );
  }
  const measure = document.createElement('div');
  measure.className = 'roster-card-measure';
  measure.setAttribute('aria-hidden', 'true');
  measure.inert = true;
  host.append(measure);
  for (const team of teams)
    for (const { row, people } of teamRows(graph, team)) {
      const id = 'duty:' + JSON.stringify([team, row.bookId, row.id, row.version]);
      const title = row.scope === graph.nodes.get(team).name ? row.name : dutyTitle(row),
        card = { id, team, row, people, title };
      card.width = people.length > 2 && host.clientWidth >= 520 ? 224 : 184;
      measure.style.width = card.width - 2 + 'px';
      measure.innerHTML = contents(card);
      card.height = measure.offsetHeight + 2;
      cards.set(id, card);
      nodes.set(id, { id, name: title, kind: 'role' });
      edges.push({
        id,
        from: team,
        to: id,
        layer: 'project',
        label: title,
        row,
        record: { id, name: title, relationType: 'project' },
      });
    }
  measure.remove();
  const index = indexExploration({ nodes: [...nodes.values()], edges });
  const layers = new Map(index.lines.map(line => [line.id, line.segments[0].layer]));
  function renderCard(el, card) {
    el.classList.add('roster-card');
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', graph.nodes.get(card.team).name + ' · ' + card.title);
    // Keep the released pin mark and node hit area. The title and names are sibling keyboard targets.
    for (const child of [...el.children]) if (!child.classList.contains('pin-mark')) child.remove();
    el.insertAdjacentHTML('beforeend', contents(card));
    el.addEventListener('pointerdown', event => {
      if (event.target.closest('button')) event.stopPropagation();
    });
    el.addEventListener('click', event => {
      const button = event.target.closest('button');
      member = button?.dataset.member ? { id: button.dataset.member, card: card.id } : null;
      if (button) {
        event.stopPropagation();
        canvas.select(card.id);
      }
    });
  }
  function publish(model) {
    scene = model;
    polishSeedNode(host);
    const card =
      cards.get(model.selected) ||
      cards.get(model.edge?.line.to) ||
      cards.get(model.edge?.line.from);
    if (!card || member?.card !== card.id || model.edge) member = null;
    for (const button of host.querySelectorAll('[data-member]'))
      button.setAttribute('aria-pressed', String(button.dataset.member === member?.id));
    const selected = member?.id || card?.team || model.selected;
    const visiblePeople = peopleInTeams(
      graph,
      model.expanded.filter(id => id !== graph.root)
    );
    notify({
      ...model,
      selected,
      edge: card ? null : model.edge,
      dutyCard: member ? null : card,
      layers,
      people: visiblePeople,
      visible: [...model.visible.filter(id => !cards.has(id)), ...visiblePeople.byPerson.keys()],
    });
  }
  Object.assign(config, comparisonScene(host, graph, config, cards), {
    rosterCards: cards,
    renderRosterCard: renderCard,
  });
  const MIN_READABLE_ZOOM = 60;
  const TARGET_READABLE_ZOOM = 68;
  let enforcingZoom = false;
  function enforceReadableZoom() {
    if (enforcingZoom || !canvas || !scene) return;
    if (scene.zoom > 0 && scene.zoom < MIN_READABLE_ZOOM) {
      enforcingZoom = true;
      try {
        canvas.zoom(TARGET_READABLE_ZOOM / scene.zoom);
      } finally {
        enforcingZoom = false;
      }
    }
  }
  canvas = mountRelationCanvas(
    host,
    config,
    index,
    new Map([
      ['orgUnit', '团队或板块'],
      ['role', '项目分工'],
      ['concept', '项目'],
    ]),
    publish
  );
  enforceReadableZoom();
  polishSeedNode(host);
  return {
    ...canvas,
    fit() {
      canvas.fit();
      enforceReadableZoom();
      polishSeedNode(host);
    },
    reveal(id, expand = true) {
      member = null;
      if (graph.nodes.get(id)?.kind === 'person') {
        const matches = [...cards.values()].filter(c => c.people.some(p => p.id === id));
        const card = matches.find(c => scene.expanded.includes(c.team)) || matches[0];
        if (card) {
          if (!scene.expanded.includes(card.team)) canvas.toggle(card.team);
          member = { id, card: card.id };
          canvas.select(card.id);
          return;
        }
      }
      if (expand && graph.nodes.get(id)?.kind === 'orgUnit' && !scene.expanded.includes(id))
        canvas.toggle(id);
      canvas.select(id);
    },
  };
}
