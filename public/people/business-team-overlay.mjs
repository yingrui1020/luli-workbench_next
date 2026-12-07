import { escape as e } from '../core/ui.mjs';
import { indexExploration } from '../ontology/exploration-relations.mjs';
import { mountRelationCanvas } from '../ontology/relation-canvas.mjs';
import { teamPeople } from './team-graph-model.mjs';
import { portrait } from './graph-portraits.mjs';

export function mountBusinessOverlay(host, graph, config, notify, business) {
  const cards = new Map(),
    show = config.showRoster;
  const measure = document.createElement('canvas').getContext('2d');
  measure.font = '600 14px ' + getComputedStyle(host).fontFamily;
  function size(card, open) {
    card.open = open;
    card.width = open ? Math.max(248, card.compactWidth) : card.compactWidth;
    card.height = open ? 34 + Math.ceil(card.people.length / 2) * 24 : 34;
  }
  for (const team of graph.assignments.keys()) {
    const people = teamPeople(graph, team),
      title = graph.nodes.get(team).name;
    if (!people.length) continue;
    const card = {
      id: team,
      title,
      people,
      compactWidth: Math.min(268, Math.max(112, Math.ceil(measure.measureText(title).width) + 80)),
    };
    size(card, config.openRosters.includes(team));
    cards.set(team, card);
  }
  const businessEdges = business?.edges || graph.edges.filter(edge => edge.layer === 'business');
  const additions = show
    ? graph.edges.filter(edge => edge.layer === 'project' && !edge.personId)
    : [];
  const nodes = new Map(
    (business?.nodes || [...graph.nodes.values()].filter(n => n.objectId)).map(n => [n.id, n])
  );
  for (const id of [graph.root, ...additions.flatMap(edge => [edge.from, edge.to])]) {
    if (!nodes.has(id)) nodes.set(id, graph.nodes.get(id));
  }
  const index = indexExploration({
    nodes: [...nodes.values()],
    edges: [...businessEdges, ...additions],
  });
  const layers = new Map(
    index.lines.map(line => [
      line.id,
      line.segments.every(s => s.layer === 'project') ? 'project' : 'business',
    ])
  );
  let canvas,
    scene,
    member = null;
  function renderCard(el, card) {
    el.classList.add('roster-card', 'business-roster-card');
    el.setAttribute('role', 'group');
    el.removeAttribute('aria-expanded');
    el.removeAttribute('aria-description');
    el.setAttribute('aria-label', card.title);
    for (const child of [...el.children]) if (!child.classList.contains('pin-mark')) child.remove();
    el.dataset.rosterOpen = String(card.open);
    const title =
      '<button type="button" class="roster-duty-heading" data-card-team="' +
      e(card.id) +
      '" aria-expanded="' +
      card.open +
      '">' +
      '<i class="mark org" aria-hidden="true"></i><span class="roster-team-name">' +
      e(card.title) +
      '</span><span class="roster-team-count">' +
      card.people.length +
      ' 人</span>' +
      '<span class="toggle" aria-hidden="true">' +
      (card.open ? '−' : '+') +
      '</span></button>';
    const people = card.open
      ? '<div class="roster-member-list">' +
        card.people
          .map(
            p =>
              '<button type="button" class="person-link roster-member" title="' +
              e(p.name) +
              '" data-member="' +
              e(p.id) +
              '" aria-pressed="false">' +
              portrait(p.person, p.name) +
              '<span>' +
              e(p.name) +
              '</span></button>'
          )
          .join('') +
        '</div>'
      : '';
    el.insertAdjacentHTML(
      'beforeend',
      '<div class="roster-card-content">' + title + people + '</div>'
    );
    el.addEventListener('pointerdown', event => {
      if (event.target.closest('[data-member]')) event.stopPropagation();
    });
    el.addEventListener('click', event => {
      event.stopPropagation();
      const id = event.target.closest('[data-member]')?.dataset.member;
      if (id) {
        member = { id, team: card.id };
        canvas.select(card.id);
        return;
      }
      member = null;
      setRosters(
        card.open ? openTeams().filter(id => id !== card.id) : [...openTeams(), card.id],
        card.id
      );
      host
        .querySelector('[data-card-team="' + CSS.escape(card.id) + '"]')
        ?.focus({ preventScroll: true });
    });
  }
  const activeCards = show && config.kinds.includes('person') ? cards : new Map();
  Object.assign(config, {
    rosterCards: activeCards,
    renderRosterCard: renderCard,
    renderPersonMark: (mark, id) => {
      const node = graph.nodes.get(id);
      if (node?.person?.id) {
        mark.insertAdjacentHTML('afterend', portrait(node.person, node.name));
        mark.nextElementSibling.classList.add('business-person-avatar');
        mark.remove();
      }
    },
  });
  canvas = mountRelationCanvas(host, config, index, config.typeLabels, model => {
    scene = model;
    if (member && (model.selected !== member.team || model.edge)) member = null;
    for (const button of host.querySelectorAll('[data-member]'))
      button.setAttribute('aria-pressed', String(button.dataset.member === member?.id));
    notify({
      ...model,
      layers,
      rosterOpen: openTeams(),
      selected: member?.id || model.selected,
      memberTeam: member?.team,
    });
  });
  function openTeams() {
    return [...activeCards.values()].filter(card => card.open).map(card => card.id);
  }
  function setRosters(ids, focus) {
    const next = new Set(ids);
    for (const card of activeCards.values()) size(card, next.has(card.id));
    if (member && !next.has(member.team)) member = null;
    canvas.resizeRosters(focus);
  }
  return {
    ...canvas,
    setRosters,
    restart() {
      member = null;
      if (openTeams().length) setRosters([]);
      canvas.restart();
    },
    reveal(id, expand = true) {
      member = null;
      const owners = [...activeCards.values()].filter(card => card.people.some(p => p.id === id));
      const owner =
        owners.find(card => card.open && card.id === config.memberTeam) ||
        owners.find(card => card.open) ||
        owners[0];
      if (owner && (!scene.visible.includes(id) || config.memberTeam === owner.id)) {
        if (!owner.open) setRosters([...openTeams(), owner.id], owner.id);
        if (!scene.visible.includes(owner.id)) canvas.ensureVisible(owner.id);
        member = { id, team: owner.id };
        canvas.select(owner.id);
      } else if (index.nodes.has(id)) {
        if (expand && activeCards.has(id) && !activeCards.get(id).open) {
          setRosters([...openTeams(), id], id);
        }
        if (scene.visible.includes(id)) canvas.select(id);
        else canvas.ensureVisible(id);
      }
    },
  };
}
