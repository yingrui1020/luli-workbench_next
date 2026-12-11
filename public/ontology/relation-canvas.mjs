import { placeFan, placeProjectTeams, bridgePosition, clearSightLines } from './relation-fan.mjs';
import {
  branchContents,
  otherEnd,
  matchingSegments,
  relationCaption,
} from './exploration-relations.mjs';
import { cardBoundary, distance, fractionInside, routeRelations } from './relation-paths.mjs';

export function mountRelationCanvas(container, config, index, typeLabels, notify) {
  const root = config.seeds[0],
    relations = index.lines,
    items = new Map();
  for (const record of index.nodes.values()) {
    const kind = { orgUnit: 'org', role: 'role', person: 'person' }[record.kind] || 'topic';
    items.set(record.id, { id: record.id, name: record.name, kind, type: record.kind });
  }
  const added = new Set(
    (config.branchState?.added || []).filter(id => items.has(id) && id !== root)
  );
  const hidden = new Set(
    (config.branchState?.hidden || []).filter(id => items.has(id) && id !== root)
  );
  container.tabIndex = -1;
  container.setAttribute('role', 'group');
  container.setAttribute('aria-label', '知识关系图');
  container.innerHTML = `<div class="relation-stage" data-part="stage" tabindex="0" role="region" aria-label="关系画布，方向键平移，加减号缩放。聚焦对象后用方向键移动并固定，回车展开或收起。">
 <div class="viewport" data-part="viewport"><div class="paper" data-part="paper"><div class="world" data-part="world">
 <svg class="ink" data-part="ink" width="1" height="1" role="group" aria-label="关系连线"></svg>
 <div class="layer" data-part="nodes" role="group" aria-label="业务对象"></div></div></div></div>
 <div class="tip" data-part="tip" role="tooltip" hidden><strong data-part="tip-text"></strong><span data-part="tip-ends"></span></div></div>`;
  const $ = key => container.querySelector('[data-part="' + key + '"]');
  const byEdge = new Map(relations.map(line => [line.id, line])),
    adjacent = new Map([...items.keys()].map(id => [id, []]));
  for (const line of relations) {
    adjacent.get(line.from).push(line);
    if (line.to !== line.from) adjacent.get(line.to).push(line);
  }
  const measure = document.createElement('canvas').getContext('2d');
  const font = getComputedStyle(container).fontFamily;
  for (const item of items.values()) {
    const seed = item.id === root,
      person = item.kind === 'person',
      bold = seed || item.kind === 'org';
    measure.font = (bold ? '600 ' : '500 ') + (seed ? 15 : person ? 13 : 13) + 'px ' + font;
    const degree = index.neighbourhood.get(item.id)?.lines.size || 0;
    const expandable = seed ? degree > 0 : degree > 1;
    const chrome = (person ? 44 : 38) + (expandable ? 26 : 0);
    const maxW = seed ? 310 : 252;
    const textW = Math.ceil(measure.measureText(item.name).width);
    const wrapped = textW + chrome > maxW;
    item.w = Math.min(maxW, Math.max(72, textW + chrome));
    item.h = wrapped ? (seed ? 54 : 48) : seed ? 42 : person ? 32 : 34;
  }
  const seedPoint = { x: 0, y: 0 },
    initial = new Map([[root, seedPoint]]);
  const stage = $('stage'),
    world = $('world'),
    tip = $('tip'),
    viewport = $('viewport'),
    paper = $('paper');
  const rootHasRelations = (index.neighbourhood.get(root)?.lines.size || 0) > 0;
  let expanded = new Map(rootHasRelations ? [[root, null]] : []),
    active = root,
    graph,
    positions = new Map(initial),
    fullLayout = new Map(initial);
  const pinPositions = new Map(),
    movedByBranch = new Map(),
    routeCache = new Map(),
    layoutBeforeBranch = new Map(),
    viewByBranch = new Map();
  let visible = new Set(),
    drawnEdges = [],
    edgeDetails = new Map(),
    edgeNodes = new Map(),
    nodeButtons = new Map(),
    traceById = new Map(),
    motionFrame = 0;
  let transform = { x: 0, y: 0, k: 1 },
    paperOrigin = { x: 0, y: 0 },
    manual = false,
    viewPreset = 'opening';
  let chosen = root,
    chosenEdge = '',
    highlightedEdge = '',
    highlightedNode = '',
    pinnedEdge = '',
    notice = '',
    destroyed = false;
  const allowed = new Set(config.kinds),
    hint = '拖动对象会固定位置，拖动空白处平移。悬停连线可查看关系。';
  const visibleEdges = () => drawnEdges;
  const exploredGraph = () => branchContents(root, expanded, added, index);
  function boxFor(id, pos, pad = 0) {
    const { w, h } = items.get(id);
    return {
      l: pos.x - w / 2 - pad,
      r: pos.x + w / 2 + pad,
      t: pos.y - h / 2 - pad,
      b: pos.y + h / 2 + pad,
    };
  }
  const overlaps = (a, b) => a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;

  function refreshGraph() {
    graph = exploredGraph();
    for (const id of expanded.keys()) if (!graph.hubs.has(id)) expanded.delete(id);
  }
  function parentOf(id) {
    if (id === root) return null;
    const attached = adjacent
      .get(id)
      .filter(e => graph.edges.has(e.id))
      .map(e => otherEnd(e, id))
      .filter(key => key !== id && expanded.has(key));
    if (attached.includes(active)) return active;
    const p = positions.get(id);
    return (
      attached.sort((a, b) => distance(p, positions.get(a)) - distance(p, positions.get(b)))[0] ||
      root
    );
  }
  function boxClear(key, p, gap = 5) {
    const b = boxFor(key, p, gap);
    for (const [id, q] of positions)
      if (id !== key && overlaps(b, boxFor(id, q, gap))) return false;
    return true;
  }

  function freePoint(key, desired, occupied, old, axis) {
    const width = items.get(key).w,
      boxes = [...occupied].filter(([id]) => id !== key).map(([k, p]) => boxFor(k, p, 8));
    let best,
      bestCost = Infinity;
    for (let ring = 0; !best || ring <= 11; ring++) {
      for (let ray = 0; ray < (ring ? 30 : 1); ray++) {
        const a = (ray * Math.PI) / 15;
        const p = {
          x: desired.x + ring * 16 * Math.cos(a),
          y: desired.y + ring * 16 * Math.sin(a),
        };
        if (boxes.some(b => overlaps(boxFor(key, p, 8), b))) continue;
        let cost = distance(p, desired);
        if (old) cost += distance(p, old) * 0.18;
        if (axis) {
          const d = (p.x - axis.start.x) * axis.x + (p.y - axis.start.y) * axis.y;
          if (d < axis.min) cost += (axis.min - d) * 2 + width * 0.2;
        }
        if (cost < bestCost) {
          best = p;
          bestCost = cost;
        }
      }
      if (best && ring * 16 > bestCost + 30) break;
    }
    return best;
  }
  function nearestSpace(key, desired, old, axis) {
    const point = freePoint(key, desired, positions, old, axis);
    positions.set(key, point);
    return point;
  }
  // Extend the actual graph by breadth-first neighbourhoods. This also lays
  // out the third participant in an assignment around its true neighbour.
  function fillBranches(start, pending, placed, edges, hints, parentOfStart) {
    const todo = new Set(pending),
      queue = [{ id: start, parent: parentOfStart }],
      visited = new Set();
    const links = new Map();
    for (const { from, to } of edges) {
      if (from === to) continue;
      if (!links.has(from)) links.set(from, []);
      if (!links.has(to)) links.set(to, []);
      links.get(from).push(to);
      links.get(to).push(from);
    }
    for (let cursor = 0; todo.size; cursor++) {
      if (cursor === queue.length) {
        const anchor = [...placed.keys()].find(
          k => !visited.has(k) && links.get(k)?.some(v => todo.has(v))
        );
        if (anchor) {
          queue.push({ id: anchor });
        } else {
          const id = todo.values().next().value;
          todo.delete(id);
          const hint = hints?.get(id) || { x: placed.get(start).x + 180, y: placed.get(start).y };
          placed.set(id, freePoint(id, hint, placed));
          queue.push({ id });
        }
      }
      const { id, parent } = queue[cursor];
      if (visited.has(id)) continue;
      visited.add(id);
      const near = links.get(id) || [],
        children = near.filter(k => todo.delete(k));
      placeFan(id, children, placed, items, edges, { parent, hints });
      for (const k of near) if (placed.has(k) && !visited.has(k)) queue.push({ id: k, parent: id });
    }
  }
  function openNeighborhood(id, parent, previous) {
    const before = new Map(positions),
      fresh = [...graph.ids].filter(key => !before.has(key));
    if (id === root) {
      for (const key of fresh)
        positions.set(key, initial.get(key) || freePoint(key, seedPoint, positions));
      return;
    }
    const base = before.get(parent) || seedPoint,
      anchor = before.get(id);
    const length = Math.max(1, distance(base, anchor));
    const axis = { x: (anchor.x - base.x) / length, y: (anchor.y - base.y) / length };
    const side = { x: -axis.y, y: axis.x };
    const point = (d, s) => ({
      x: base.x + axis.x * d + side.x * s,
      y: base.y + axis.y * d + side.y * s,
    });
    const project = p => ({
      d: (p.x - base.x) * axis.x + (p.y - base.y) * axis.y,
      s: (p.x - base.x) * side.x + (p.y - base.y) * side.y,
    });
    const incident = new Set(adjacent.get(id).map(e => otherEnd(e, id)));
    const shared = [...incident].filter(
      key =>
        !config.pinned.includes(key) &&
        before.has(key) &&
        key !== parent &&
        !expanded.has(key) &&
        adjacent.get(id).some(e => otherEnd(e, id) === key && !previous.edges.has(e.id))
    );
    const count = fresh.length + shared.length;
    const room = fresh.length ? 30 + Math.sqrt(count) * 21 : Math.min(72, shared.length * 24);
    const newLength = length + room;
    const lines = relations.filter(e => graph.edges.has(e.id));
    const bridge = shared.map(key => ({ key, ...project(before.get(key)) }));
    for (const key of [id, ...shared]) if (!config.pinned.includes(key)) positions.delete(key);
    const hub = config.pinned.includes(id)
      ? anchor
      : nearestSpace(id, point(newLength, 0), anchor, { ...axis, start: base, min: length * 0.85 });
    const hubFrame = project(hub);
    for (const sign of [-1, 1]) {
      const group = bridge
        .filter(n => (Math.sign(n.s) || 1) === sign)
        .sort((a, b) => Math.abs(a.s) - Math.abs(b.s));
      let previousAcross = 0;
      group.forEach(({ key, d, s }, i) => {
        const across = Math.max(Math.abs(s) * 0.63, previousAcross + (i ? 81 : 80));
        previousAcross = across;
        const depth = Math.min(
          hubFrame.d * (i ? 0.84 : 0.79),
          Math.max(hubFrame.d * 0.58, 0.41 * d + 0.59 * (hubFrame.d - 105))
        );
        const preferred = point(depth, sign * across),
          old = before.get(key);
        positions.set(
          key,
          bridgePosition(key, id, old, preferred, positions, items, lines) ||
            freePoint(key, preferred, positions, old)
        );
      });
    }
    fillBranches(id, fresh, positions, lines, null, parent);
    clearSightLines(
      positions,
      items,
      lines,
      new Set([root, ...expanded.keys(), ...pinPositions.keys()]),
      before
    );
    const adjustments = [];
    for (const [key, original] of before)
      if (distance(original, positions.get(key)) > 0.01) adjustments.push({ key, original });
    movedByBranch.set(id, adjustments);
  }
  function closeNeighborhood() {
    for (const key of positions.keys()) if (!graph.ids.has(key)) positions.delete(key);
    for (const [branch, changes] of [...movedByBranch].reverse()) {
      if (expanded.has(branch)) continue;
      for (const { key, original } of changes) {
        if (!positions.has(key) || expanded.has(key)) continue;
        const touchesOtherOpen = adjacent
          .get(key)
          .some(e => otherEnd(e, key) !== root && graph.hubs.has(otherEnd(e, key)));
        if (!touchesOtherOpen && boxClear(key, original, 6)) positions.set(key, original);
      }
      movedByBranch.delete(branch);
    }
    if ([...expanded.keys()].every(key => key === root))
      positions = new Map([...graph.ids].map(key => [key, initial.get(key) || positions.get(key)]));
  }
  function resetModel() {
    expanded = new Map(rootHasRelations ? [[root, null]] : []);
    active = root;
    positions = new Map(initial);
    movedByBranch.clear();
    viewByBranch.clear();
    layoutBeforeBranch.clear();
    routeCache.clear();
    refreshGraph();
    fullLayout = new Map(positions);
  }

  function updateVisibility() {
    visible = new Set(
      [...graph.ids].filter(
        id => (id === root || allowed.has(items.get(id).type)) && !hidden.has(id)
      )
    );
    edgeDetails = new Map();
    drawnEdges = [];
    for (const key of graph.edges) {
      const line = byEdge.get(key);
      if (!visible.has(line.from) || !visible.has(line.to)) continue;
      const segments = matchingSegments(line, graph.facts, config.relation);
      if (!segments.length) continue;
      edgeDetails.set(key, { line, segments, label: relationCaption(segments) });
      drawnEdges.push(line);
    }
  }
  // Working positions are in graph coordinates. Filtering lays out only visible cards.
  // Keep a separate full layout so a temporary filter cannot erase an expanded branch.
  function anchoredLayout(base) {
    const placed = new Map();
    for (const [id, p] of pinPositions) if (base.has(id)) placed.set(id, p);
    if (!placed.size) return new Map(base);
    for (const [id, point] of base) {
      if (!placed.has(id)) placed.set(id, freePoint(id, point, placed));
    }
    return placed;
  }
  function projectedLayout(previous = null, previousBase = null) {
    updateVisibility();
    if (visible.size === graph.ids.size) {
      positions = anchoredLayout(fullLayout);
      return;
    }
    const placed = new Map();
    for (const [id, p] of pinPositions)
      if (visible.has(id)) {
        placed.set(id, p);
      }
    const origin = fullLayout.get(root);
    const direct = [...visible].filter(
      id =>
        id !== root &&
        adjacent.get(root).some(e => graph.edges.has(e.id) && otherEnd(e, root) === id)
    );
    const fixedDirect = direct.filter(id => pinPositions.has(id));
    let shift = { x: 0, y: 0 };
    for (const id of fixedDirect) {
      const p = pinPositions.get(id),
        ref = fullLayout.get(id);
      shift.x += ((p.x - ref.x) * 0.17) / fixedDirect.length;
      shift.y += ((p.y - ref.y) * 0.17) / fixedDirect.length;
    }
    const limit = n => Math.max(-48, Math.min(48, n));
    if (!placed.has(root))
      placed.set(
        root,
        freePoint(
          root,
          previous?.get(root) || { x: origin.x + limit(shift.x), y: origin.y + limit(shift.y) },
          placed
        )
      );
    if (previous && previousBase) {
      for (const [id, old] of previous) {
        const a = previousBase.get(id),
          b = fullLayout.get(id);
        if (!placed.has(id) && visible.has(id) && a && b && distance(a, b) < 1) {
          placed.set(id, freePoint(id, old, placed));
        }
      }
    }
    fillBranches(
      root,
      [...visible].filter(id => !placed.has(id)),
      placed,
      drawnEdges,
      fullLayout
    );
    clearSightLines(
      placed,
      items,
      drawnEdges,
      new Set([root, ...expanded.keys(), ...pinPositions.keys()]),
      previous || fullLayout
    );
    positions = new Map([...fullLayout, ...placed]);
  }
  function frameScope() {
    const old = { ...transform };
    fit('opening');
    const anchors = [...pinPositions].filter(([id]) => visible.has(id));
    if (!anchors.length) return;
    const w = viewport.clientWidth,
      h = viewport.clientHeight,
      b = allBounds(),
      k = transform.k;
    const maxShift = (d, span) => Math.max(-span * 0.07, Math.min(span * 0.07, d));
    const bound = (d, lo, hi) => Math.max(lo, Math.min(hi, d));
    let dx = 0,
      dy = 0;
    for (const [, p] of anchors) {
      dx += (p.x * (old.k - k) + old.x - transform.x) / anchors.length;
      dy += (p.y * (old.k - k) + old.y - transform.y) / anchors.length;
    }
    transform.x = bound(transform.x + maxShift(dx, w), w * 0.09 - b.l * k, w * 0.91 - b.r * k);
    transform.y = bound(transform.y + maxShift(dy, h), h * 0.09 - b.t * k, h * 0.91 - b.b * k);
  }
  function reflowScope() {
    const before = screenCenters(),
      paths = captureTraces();
    projectedLayout();
    render();
    if (!manual && expanded.size <= 1) frameScope();
    else if (manual) {
      containScene(chosen || root);
      manual = true;
      viewPreset = 'manual';
    } else fit('fit');
    applyTransform();
    moveNodes(before, chosen || root, paths);
    publish();
  }

  function canOpen(id) {
    const near = index.neighbourhood.get(id);
    return (
      !!near &&
      [...near.lines].some(key => {
        const line = byEdge.get(key);
        return (
          [line.from, line.to].every(k => k === root || allowed.has(items.get(k).type)) &&
          matchingSegments(line, near.facts, config.relation).some(
            s => !graph.facts.has(s.record.id)
          )
        );
      })
    );
  }
  function create(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  }
  function place(el, x, y, w, h) {
    Object.assign(el.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' });
  }

  const svgElement = name => document.createElementNS('http://www.w3.org/2000/svg', name);
  function setTrace(group, path) {
    const d =
      path.d ||
      path.map((p, i) => (i ? 'L' : 'M') + p.x.toFixed(2) + ',' + p.y.toFixed(2)).join(' ');
    for (const line of group.children) line.setAttribute('d', d);
    group.hit.setAttribute('d', d);
    group.points = path;
  }
  function paintEdges() {
    cancelAnimationFrame(motionFrame);
    routeRelations(items, positions, visible, drawnEdges, routeCache);
    const drawing = svgElement('g'),
      targets = svgElement('g');
    drawing.setAttribute('aria-hidden', 'true');
    traceById = new Map();
    edgeNodes = new Map();
    for (const edge of visibleEdges()) {
      const path = routeCache.get(edge.id),
        group = svgElement('g');
      group.setAttribute('class', 'trace');
      for (const cls of ['under', 'stroke']) {
        const line = svgElement('path');
        line.setAttribute('class', cls);
        line.setAttribute('aria-hidden', 'true');
        group.append(line);
      }
      const hit = svgElement('path');
      hit.setAttribute('class', 'edge-hit');
      hit.dataset.edge = edge.id;
      hit.setAttribute('role', 'button');
      hit.tabIndex = 0;
      hit.setAttribute(
        'aria-label',
        items.get(edge.from).name +
          '与' +
          items.get(edge.to).name +
          '的关系，' +
          edgeDetails.get(edge.id).label
      );
      group.hit = hit;
      group.dataset.trace = edge.id;
      setTrace(group, path);
      drawing.append(group);
      targets.append(hit);
      traceById.set(edge.id, group);
      edgeNodes.set(edge.id, [hit]);
    }
    $('ink').replaceChildren(drawing, targets);
  }

  function decorateNode(el, id) {
    const fixed = pinPositions.has(id),
      open = expanded.has(id),
      item = items.get(id);
    el.classList.toggle('is-pinned', fixed);
    el.setAttribute(
      'aria-description',
      (id === root ? '起点' : typeLabels.get(item.type) || '对象') +
        '。' +
        (fixed ? '位置已固定。' : '') +
        (open ? '点击收起关联。' : canOpen(id) ? '点击展开关联。' : '点击查看详情。') +
        '拖动或按方向键移动并固定。'
    );
  }
  function paintNodes() {
    const frag = document.createDocumentFragment();
    nodeButtons = new Map();
    for (const id of visible) {
      const item = items.get(id),
        p = positions.get(id);
      const hasRelations = (index.neighbourhood.get(id)?.lines.size || 0) > 0;
      const open = hasRelations && expanded.has(id),
        toggle = hasRelations && (open || canOpen(id));
      const style = id === root ? item.kind + ' seed' : item.kind;
      const roster = config.rosterCards?.get(id);
      const el = create(roster ? 'div' : 'button', 'node ' + style + (toggle ? '' : ' leaf'));
      el.type = 'button';
      el.setAttribute('aria-label', item.name);
      el.dataset.id = id;
      el.title = item.name;
      const pin = create('span', 'pin-mark');
      pin.setAttribute('aria-hidden', 'true');
      pin.innerHTML =
        '<svg viewBox="0 0 16 16"><path d="m9 2 5 5-1 1-1.5-.5L9 10l.2 2-2.4-2.4L3 13l3.4-3.8L4 6.8l2 .2 2.5-2.5L8 3z"/></svg>';
      el.append(pin);
      if (toggle) {
        el.type = 'button';
        el.setAttribute('aria-label', item.name);
        el.setAttribute('aria-expanded', String(open));
      }
      decorateNode(el, id);
      if (id === chosen) el.classList.add('active');
      const mark =
        item.kind === 'person'
          ? create('span', 'avatar', item.name[0])
          : create('i', 'mark ' + item.kind);
      mark.setAttribute('aria-hidden', 'true');
      el.append(mark, create('span', 'name', item.name));
      if (toggle) {
        const glyph = create('span', 'toggle', open ? '−' : '+');
        glyph.setAttribute('aria-hidden', 'true');
        el.append(glyph);
      }
      if (roster) config.renderRosterCard(el, roster);
      else if (item.kind === 'person') config.renderPersonMark?.(mark, id);
      const full = config.fullLabels?.get(id);
      if (full) {
        el.title = full;
        el.setAttribute('aria-label', full);
      }
      place(el, p.x - item.w / 2, p.y - item.h / 2, item.w, item.h);
      frag.append(el);
      nodeButtons.set(id, el);
    }
    $('nodes').replaceChildren(frag);
  }

  function updateHighlight() {
    const relation = byEdge.get(highlightedEdge);
    for (const [id, segments] of edgeNodes) {
      const edge = byEdge.get(id);
      const lit = highlightedEdge
        ? id === highlightedEdge
        : highlightedNode && (edge.from === highlightedNode || edge.to === highlightedNode);
      const branch =
        id === chosenEdge ||
        (chosen && chosen !== root && (edge.from === chosen || edge.to === chosen));
      const trace = traceById.get(id);
      trace.classList.toggle('lit', Boolean(lit));
      trace.classList.toggle('branch', branch);
      trace.classList.toggle('quiet', Boolean((highlightedEdge || highlightedNode) && !lit));
      for (const el of segments) {
        el.classList.toggle('lit', Boolean(lit));
        el.classList.toggle('quiet', Boolean((highlightedEdge || highlightedNode) && !lit));
        el.classList.toggle('branch', branch);
      }
    }
    for (const [id, button] of nodeButtons)
      button.classList.toggle(
        'endpoint',
        Boolean(relation && (relation.from === id || relation.to === id))
      );
    if (highlightedEdge && traceById.has(highlightedEdge)) {
      const line = traceById.get(highlightedEdge);
      if (line.parentNode.lastChild !== line) line.parentNode.append(line);
    }
  }
  function clearTip() {
    pinnedEdge = '';
    highlightedEdge = '';
    highlightedNode = '';
    tip.hidden = true;
    updateHighlight();
  }

  function arrangeLevels() {
    const levels = [[root]],
      seen = new Set([root]);
    for (let i = 0; i < levels.length; i++) {
      const next = [];
      for (const id of levels[i])
        for (const line of adjacent.get(id)) {
          const other = otherEnd(line, id);
          if (!edgeDetails.has(line.id) || seen.has(other)) continue;
          seen.add(other);
          next.push(other);
        }
      if (next.length) levels.push(next);
    }
    const detached = [...visible].filter(id => !seen.has(id));
    if (detached.length) levels.push(detached);
    const placed = new Map([...pinPositions].filter(([id]) => visible.has(id)));
    const width = Math.max(
      560,
      Math.sqrt(
        [...visible].reduce((n, id) => n + (items.get(id).w + 24) * (items.get(id).h + 52), 0)
      ) * 1.7
    );
    let top = 0;
    for (const level of levels) {
      let row = [],
        used = 0,
        height = 0;
      const placeRow = () => {
        let x = -used / 2;
        for (const id of row) {
          const item = items.get(id),
            p = { x: x + item.w / 2, y: top + height / 2 };
          if (!placed.has(id)) placed.set(id, freePoint(id, p, placed));
          x += item.w + 22;
        }
        top += height + 20;
        row = [];
        used = 0;
        height = 0;
      };
      for (const id of level) {
        const item = items.get(id);
        if (row.length && used + item.w + 22 > width) placeRow();
        row.push(id);
        used += item.w + 22;
        height = Math.max(height, item.h);
      }
      if (row.length) placeRow();
      top += 46;
    }
    positions = new Map([...positions, ...placed]);
  }
  function render() {
    clearTip();
    updateVisibility();
    if (config.layout === 'hierarchy') arrangeLevels();
    if (chosen && !visible.has(chosen)) chosen = '';
    if (chosenEdge && !drawnEdges.some(e => e.id === chosenEdge)) chosenEdge = '';
    paintEdges();
    paintNodes();
    updateHighlight();
  }
  function screenCenters() {
    const map = new Map();
    for (const [id, el] of nodeButtons) {
      const b = el.getBoundingClientRect();
      map.set(id, { x: b.left + b.width / 2, y: b.top + b.height / 2, width: b.width });
    }
    return map;
  }

  function captureTraces() {
    const origin = world.getBoundingClientRect(),
      k = transform.k,
      result = new Map();
    for (const [key, trace] of traceById)
      result.set(
        key,
        trace.points.map(p => ({ x: origin.x + p.x * k, y: origin.y + p.y * k }))
      );
    return result;
  }
  function knots(pts) {
    const stops = [0];
    for (let i = 1; i < pts.length; i++) stops.push(stops[i - 1] + distance(pts[i], pts[i - 1]));
    const total = stops[stops.length - 1] || 1;
    return stops.map(v => v / total);
  }
  function atKnot(pts, stops, u) {
    let i = 1;
    while (i < stops.length - 1 && stops[i] < u) i++;
    const t = (u - stops[i - 1]) / Math.max(0.00001, stops[i] - stops[i - 1]),
      a = pts[i - 1],
      b = pts[i];
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  }
  function moveNodes(before, anchor, oldPaths) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const after = screenCenters(),
      k = transform.k,
      origin = world.getBoundingClientRect(),
      duration = 260;
    const easing = 'cubic-bezier(.3333,1,.6667,1)';
    for (const [id, el] of nodeButtons) {
      const present = before.has(id),
        p = before.get(id) || before.get(anchor),
        q = after.get(id);
      if (!p || !q) continue;
      const dx = (p.x - q.x) / k,
        dy = (p.y - q.y) / k;
      const ratio = present ? p.width / q.width : 1;
      if (present && Math.hypot(dx, dy) < 0.8 && Math.abs(ratio - 1) < 0.002) continue;
      const f = present ? 1 : Math.min(1, 24 / Math.max(1, Math.hypot(dx, dy)));
      el.animate(
        [
          {
            transform: 'translate(' + dx * f + 'px,' + dy * f + 'px) scale(' + ratio + ')',
            opacity: present ? 1 : 0,
          },
          { transform: 'none', opacity: 1 },
        ],
        { duration, easing }
      );
    }
    const morph = [];
    for (const [id, trace] of traceById) {
      const path = routeCache.get(id),
        prev = oldPaths.get(id);
      if (!prev) {
        trace.animate([{ opacity: 0 }, { opacity: 0, offset: 0.28 }, { opacity: 1 }], { duration });
        continue;
      }
      const a = prev.map(p => ({ x: (p.x - origin.x) / k, y: (p.y - origin.y) / k }));
      if (a.length === path.length && a.every((p, i) => distance(p, path[i]) < 0.5)) continue;
      const ak = knots(a),
        bk = knots(path),
        u = [...new Set([...ak, ...bk])].sort((x, y) => x - y);
      morph.push({
        trace,
        id,
        path,
        from: u.map(t => atKnot(a, ak, t)),
        to: u.map(t => atKnot(path, bk, t)),
      });
      edgeNodes.get(id).forEach(el => el.classList.add('moving'));
    }
    const start = performance.now();
    function step(now) {
      const t = Math.min(1, Math.max(0, (now - start) / duration)),
        p = 1 - (1 - t) ** 3;
      for (const m of morph) {
        if (t === 1) {
          setTrace(m.trace, m.path);
          edgeNodes.get(m.id)?.forEach(el => el.classList.remove('moving'));
          continue;
        }
        setTrace(
          m.trace,
          m.from.map((a, i) => ({ x: a.x + (m.to[i].x - a.x) * p, y: a.y + (m.to[i].y - a.y) * p }))
        );
      }
      if (t < 1 && morph.length) motionFrame = requestAnimationFrame(step);
    }
    step(start);
  }
  function allBounds() {
    let l = Infinity,
      r = -Infinity,
      t = Infinity,
      b = -Infinity;
    for (const id of visible) {
      const box = boxFor(id, positions.get(id));
      l = Math.min(l, box.l);
      r = Math.max(r, box.r);
      t = Math.min(t, box.t);
      b = Math.max(b, box.b);
    }
    for (const points of routeCache.values())
      for (const p of points) {
        l = Math.min(l, p.x);
        r = Math.max(r, p.x);
        t = Math.min(t, p.y);
        b = Math.max(b, p.y);
      }
    return { l, r, t, b };
  }
  // At overview zoom the names use some of the space otherwise taken by padding.
  let typeZoom = -1,
    typedButtons = null;
  function updateTypography() {
    const k = transform.k;
    if (typeZoom === k && typedButtons === nodeButtons) return;
    typeZoom = k;
    typedButtons = nodeButtons;
    const compact = k < 0.86,
      small = k < 0.72;
    world.dataset.compact = compact ? 'yes' : 'no';
    world.dataset.small = small ? 'yes' : 'no';
    for (const [id, el] of nodeButtons) {
      const item = items.get(id),
        person = item.kind === 'person',
        seed = id === root;
      const base = seed ? 17 : person ? 13 : 14;
      if (config.rosterCards?.has(id)) continue;
      const name = el.querySelector('.name');
      if (!compact) {
        name.style.fontSize = '';
        continue;
      }
      const toggle = !!el.querySelector('.toggle'),
        decor = person ? (small ? 0 : 14) : seed ? 7 : item.kind === 'role' ? 10 : 8;
      const furniture = 2 + 6 + (decor ? decor + 4 : 0) + (toggle ? 21 : 0);
      const oldText = item.w - (person ? 42 : 37) - (adjacent.get(id).length > 1 || seed ? 27 : 0);
      const fit = (base * (item.w - furniture)) / Math.max(1, oldText);
      const target = seed ? 13 : person ? 10.2 : 11;
      const font = Math.max(base, Math.min(base * 1.48, fit, target / k));
      name.style.fontSize = font.toFixed(2) + 'px';
    }
  }

  function applyTransform() {
    updateTypography();
    const b = allBounds(),
      { x, y, k } = transform,
      margin = 12;
    // Add paper on the side that needs it. When paper grows to the left or top,
    // move the scroll origin by the same amount to keep the current view steady.
    let left = 0,
      top = 0;
    for (let pass = 0; pass < 2; pass++) {
      const w = viewport.clientWidth,
        h = viewport.clientHeight;
      left = Math.max(0, Math.ceil(margin - b.l * k - x));
      top = Math.max(0, Math.ceil(margin - b.t * k - y));
      const right = Math.max(0, Math.ceil(b.r * k + x + margin - w)),
        bottom = Math.max(0, Math.ceil(b.b * k + y + margin - h));
      paper.style.width = w + left + right + 'px';
      paper.style.height = h + top + bottom + 'px';
    }
    viewport.scrollLeft = left;
    viewport.scrollTop = top;
    paperOrigin = { x: x + viewport.scrollLeft, y: y + viewport.scrollTop };
    world.style.transform =
      'translate(' + paperOrigin.x + 'px,' + paperOrigin.y + 'px) scale(' + k + ')';
  }
  viewport.addEventListener(
    'scroll',
    () => {
      const x = paperOrigin.x - viewport.scrollLeft,
        y = paperOrigin.y - viewport.scrollTop;
      if (Math.abs(x - transform.x) < 0.1 && Math.abs(y - transform.y) < 0.1) return;
      transform = { x, y, k: transform.k };
      manual = true;
      clearTip();
    },
    { passive: true }
  );
  function fit(preset = 'fit') {
    viewPreset = preset;
    manual = false;
    const b = allBounds(),
      w = viewport.clientWidth,
      h = viewport.clientHeight;
    if (!w || !h) return;
    const width = Math.max(1, b.r - b.l),
      height = Math.max(1, b.b - b.t);
    const cap = Math.min(
      1.28,
      (w - 2 * Math.min(26, w * 0.035)) / width,
      (h - 2 * Math.min(24, h * 0.05)) / height
    );
    const opening = Math.min(0.8, (w * 0.75) / width, (h * 0.74) / height);
    const k = preset === 'opening' ? Math.min(cap, opening) : cap;
    transform = { k, x: (w - width * k) / 2 - b.l * k, y: (h - height * k) / 2 - b.t * k };
    applyTransform();
  }
  function containScene(anchor, oldAnchor) {
    const w = viewport.clientWidth,
      h = viewport.clientHeight;
    if (!w || !h) return;
    const b = allBounds(),
      old = { ...transform };
    const firstBranch = expanded.size <= 2;
    const px = firstBranch ? w * 0.1 : Math.min(30, w * 0.05);
    const py = firstBranch ? h * 0.1 : Math.min(25, h * 0.055);
    const alreadyFits =
      b.l * old.k + old.x >= px &&
      b.r * old.k + old.x <= w - px &&
      b.t * old.k + old.y >= py &&
      b.b * old.k + old.y <= h - py;
    manual = false;
    if (alreadyFits) return;
    const k = Math.min(
      old.k,
      (w - 2 * px) / Math.max(1, b.r - b.l),
      (h - 2 * py) / Math.max(1, b.b - b.t)
    );
    const p = positions.get(anchor) || positions.get(root),
      ref = oldAnchor || p;
    const closest = (value, min, max) => Math.max(min, Math.min(max, value));
    transform = {
      k,
      x: closest(old.x + ref.x * old.k - p.x * k, px - b.l * k, w - px - b.r * k),
      y: closest(old.y + ref.y * old.k - p.y * k, py - b.t * k, h - py - b.b * k),
    };
  }
  function zoomBy(factor, x = viewport.clientWidth / 2, y = viewport.clientHeight / 2) {
    const k = Math.max(0.15, Math.min(2.8, transform.k * factor)),
      r = k / transform.k;
    transform = { k, x: x - (x - transform.x) * r, y: y - (y - transform.y) * r };
    manual = true;
    viewPreset = 'manual';
    clearTip();
    applyTransform();
    publish();
  }

  function toggleBranch(id) {
    const closing = expanded.has(id);
    if (!closing && !canOpen(id)) return;
    const before = screenCenters(),
      previous = new Set(visible),
      previousGraph = graph,
      oldPaths = captureTraces(),
      formerView = { ...transform };
    const oldAnchor = positions.get(id),
      previousBase = fullLayout,
      previousVisible = new Map([...visible].map(key => [key, positions.get(key)]));
    positions = anchoredLayout(fullLayout);
    const parent = closing ? expanded.get(id) : parentOf(id);
    if (closing) expanded.delete(id);
    else {
      layoutBeforeBranch.set(id, {
        state: JSON.stringify([...expanded]),
        positions: new Map(positions),
      });
      expanded.set(id, parent);
    }
    refreshGraph();
    if (closing) {
      const previousLayout = layoutBeforeBranch.get(id);
      closeNeighborhood(id);
      if (previousLayout?.state === JSON.stringify([...expanded]))
        positions = new Map(previousLayout.positions);
      for (const key of layoutBeforeBranch.keys())
        if (!expanded.has(key)) layoutBeforeBranch.delete(key);
    } else openNeighborhood(id, parent, previousGraph);
    fullLayout = new Map(positions);
    projectedLayout(closing ? null : previousVisible, previousBase);
    active = closing ? (graph.hubs.has(parent) ? parent : root) : id;
    chosen = id;
    chosenEdge = '';
    render();
    const originalView = viewByBranch.get(id);
    if (
      closing &&
      originalView &&
      !manual &&
      originalView.w === viewport.clientWidth &&
      originalView.h === viewport.clientHeight &&
      Math.abs(originalView.after.k - formerView.k) < 0.002 &&
      distance(originalView.after, formerView) < 1
    ) {
      transform = { ...originalView.before };
      containScene(id);
      manual = false;
    } else containScene(id, oldAnchor);
    if (!closing)
      viewByBranch.set(id, {
        before: formerView,
        after: { ...transform },
        w: viewport.clientWidth,
        h: viewport.clientHeight,
      });
    else for (const key of viewByBranch.keys()) if (!expanded.has(key)) viewByBranch.delete(key);
    viewPreset = 'scene';
    applyTransform();
    const el = nodeButtons.get(id);
    if (el?.matches('button')) el.focus({ preventScroll: true });
    else stage.focus({ preventScroll: true });
    moveNodes(before, id, oldPaths);
    const name = items.get(id).name;
    if (closing) {
      const removed = [...previous].filter(key => !visible.has(key)).length;
      notice = '已收起' + name + (removed ? '，从图中收起 ' + removed + ' 个对象。' : '。');
    } else {
      const added = [...visible].filter(key => !previous.has(key)).length;
      const shared = adjacent
        .get(id)
        .filter(
          e =>
            !previousGraph.edges.has(e.id) &&
            previous.has(otherEnd(e, id)) &&
            visible.has(otherEnd(e, id))
        ).length;
      const notes = [];
      if (added) notes.push('新增 ' + added + ' 个对象');
      if (shared) notes.push('连到了图上已有的 ' + shared + ' 个对象');
      notice = name + '已展开。' + (notes.length ? notes.join('，') + '。' : '');
    }
    publish();
  }

  function positionTip(clientX, clientY) {
    const box = stage.getBoundingClientRect(),
      px = clientX - box.left,
      py = clientY - box.top;
    const w = tip.offsetWidth,
      h = tip.offsetHeight,
      edge = byEdge.get(highlightedEdge),
      k = transform.k;
    const ends = edge
      ? [edge.from, edge.to].map(id => nodeButtons.get(id).getBoundingClientRect())
      : [];
    const ink = traceById.get(highlightedEdge)?.points || [],
      origin = world.getBoundingClientRect();
    const path = ink.map(p => ({
      x: origin.x - box.left + k * p.x,
      y: origin.y - box.top + k * p.y,
    }));
    const options = [
      [px + 13, py + 13],
      [px + 13, py - h - 13],
      [px - w - 13, py + 13],
      [px - w - 13, py - h - 13],
    ];
    let winner,
      minimum = Infinity;
    for (const [x, y] of options) {
      const l = Math.max(8, Math.min(stage.clientWidth - w - 8, x)),
        t = Math.max(8, Math.min(stage.clientHeight - h - 8, y));
      const r = { l, t, r: l + w, b: t + h };
      let cost = (Math.abs(x - l) + Math.abs(y - t)) * 0.04;
      for (const e of ends)
        cost +=
          Math.max(0, Math.min(r.r, e.right - box.left + 4) - Math.max(l, e.left - box.left - 4)) *
          Math.max(0, Math.min(r.b, e.bottom - box.top + 4) - Math.max(t, e.top - box.top - 4));
      for (let i = 1; i < path.length; i++)
        cost += fractionInside(path[i - 1], path[i], r) * distance(path[i - 1], path[i]) * 2;
      if (cost < minimum) {
        minimum = cost;
        winner = r;
      }
    }
    tip.style.left = winner.l + 'px';
    tip.style.top = winner.t + 'px';
  }
  function showTip(id, x, y) {
    const edge = byEdge.get(id);
    if (!edge) return;
    if (highlightedEdge !== id || tip.hidden) {
      highlightedEdge = id;
      highlightedNode = '';
      $('tip-text').textContent = edgeDetails.get(id).label;
      $('tip-ends').textContent = items.get(edge.from).name + ' · ' + items.get(edge.to).name;
      tip.hidden = false;
      updateHighlight();
    }
    positionTip(x, y);
  }
  function showFocusedEdge(el) {
    const p = el.getPointAtLength(el.getTotalLength() / 2).matrixTransform(el.getScreenCTM());
    showTip(el.dataset.edge, p.x, p.y);
  }
  let drag = null,
    suppressClick = false;
  function showDragPosition(id, point) {
    positions.set(id, point);
    const el = nodeButtons.get(id),
      item = items.get(id);
    el.style.left = point.x - item.w / 2 + 'px';
    el.style.top = point.y - item.h / 2 + 'px';
    for (const edge of drawnEdges) {
      if (edge.from !== id && edge.to !== id) continue;
      if (edge.from === edge.to) {
        const loop = new Map();
        routeRelations(items, positions, visible, [edge], loop);
        setTrace(traceById.get(edge.id), loop.get(edge.id));
        continue;
      }
      const a = positions.get(edge.from),
        b = positions.get(edge.to);
      setTrace(traceById.get(edge.id), [
        cardBoundary(a, b, items.get(edge.from)),
        cardBoundary(b, a, items.get(edge.to)),
      ]);
    }
  }
  function availablePinPoint(id, desired) {
    // A hidden fixed node will need its spot when its type is shown again.
    // Only keep that spot clear when adding another pin.
    const others = new Map(pinPositions);
    for (const key of visible) if (key !== id) others.set(key, positions.get(key));
    others.delete(id);
    const box = boxFor(id, desired, 1);
    if (![...others].some(([key, p]) => overlaps(box, boxFor(key, p, 1)))) return desired;
    return freePoint(id, desired, others);
  }
  function pinAt(id, desired) {
    const point = availablePinPoint(id, desired);
    positions.set(id, point);
    pinPositions.set(id, point);
    if (!config.pinned.includes(id)) config.pinned = [...config.pinned, id];
    chosen = id;
    chosenEdge = '';
    notice =
      items.get(id).name + (distance(point, desired) > 1 ? '已固定在旁边的空位。' : '已固定。');
    render();
    applyTransform();
  }
  function placePin(id, desired) {
    pinAt(id, desired);
    const node = nodeButtons.get(id);
    (node?.querySelector('[data-card-team]') || node)?.focus({ preventScroll: true });
    publish();
  }
  function togglePin() {
    const id = chosen;
    if (!id || !visible.has(id)) return;
    if (config.pinned.includes(id)) {
      pinAt(id, positions.get(id));
    } else {
      pinPositions.delete(id);
      notice = items.get(id).name + '已取消固定，下次布局时会重新排位。';
      decorateNode(nodeButtons.get(id), id);
    }
    publish();
  }
  stage.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || drag) return;
    const bounds = viewport.getBoundingClientRect();
    if (
      event.clientX >= bounds.left + viewport.clientWidth ||
      event.clientY >= bounds.top + viewport.clientHeight
    )
      return;
    const id = event.target.closest('.node')?.dataset.id;
    suppressClick = false;
    drag = {
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      id,
      start: id ? positions.get(id) : null,
      originX: transform.x,
      originY: transform.y,
      moved: false,
    };
  });
  stage.addEventListener('pointermove', event => {
    if (drag && drag.pointer === event.pointerId) {
      const dx = event.clientX - drag.x,
        dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) > 4) {
        drag.moved = true;
        clearTip();
        stage.classList.add('panning');
        stage.setPointerCapture(event.pointerId);
        if (drag.id) {
          cancelAnimationFrame(motionFrame);
          for (const btn of nodeButtons.values()) btn.getAnimations().forEach(a => a.finish());
          for (const [key, line] of traceById) {
            setTrace(line, routeCache.get(key));
            line.hit.classList.remove('moving');
          }
          nodeButtons.get(drag.id).classList.add('dragging');
        }
      }
      if (drag.moved) {
        if (drag.id)
          showDragPosition(drag.id, {
            x: drag.start.x + dx / transform.k,
            y: drag.start.y + dy / transform.k,
          });
        else {
          transform.x = drag.originX + dx;
          transform.y = drag.originY + dy;
          manual = true;
          viewPreset = 'manual';
          applyTransform();
        }
        return;
      }
    }
    if (pinnedEdge || event.pointerType === 'touch') return;
    const line = event.target.closest('[data-edge]');
    if (line) {
      showTip(line.dataset.edge, event.clientX, event.clientY);
      return;
    }
    const node = event.target.closest('[data-id]'),
      id = node?.dataset.id || '';
    if (highlightedNode !== id || highlightedEdge) {
      highlightedNode = id;
      highlightedEdge = '';
      tip.hidden = true;
      updateHighlight();
    }
  });
  function stopDrag(event) {
    if (!drag || drag.pointer !== event.pointerId) return;
    const d = drag;
    drag = null;
    stage.classList.remove('panning');
    if (!d.moved) return;
    suppressClick = true;
    if (stage.hasPointerCapture(event.pointerId)) stage.releasePointerCapture(event.pointerId);
    if (!d.id) return;
    if (event.type === 'pointerup')
      placePin(d.id, {
        x: d.start.x + (event.clientX - d.x) / transform.k,
        y: d.start.y + (event.clientY - d.y) / transform.k,
      });
    else {
      positions.set(d.id, d.start);
      render();
      applyTransform();
    }
  }
  stage.addEventListener('pointerup', stopDrag);
  stage.addEventListener('pointercancel', stopDrag);
  stage.addEventListener('lostpointercapture', event => {
    if (drag?.moved && event.target === stage) stopDrag(event);
  });
  stage.addEventListener('pointerleave', () => {
    if (drag && !drag.moved) drag = null;
    if (!drag && !pinnedEdge) clearTip();
  });
  stage.addEventListener('click', event => {
    if (suppressClick && event.detail !== 0) {
      suppressClick = false;
      return;
    }
    const node = event.target.closest('[data-id]');
    if (node) {
      const id = node.dataset.id;
      if (expanded.has(id) || canOpen(id)) toggleBranch(id);
      else select(id);
      return;
    }
    const line = event.target.closest('[data-edge]');
    if (line) {
      const id = line.dataset.edge;
      if (chosenEdge === id) {
        select('');
        return;
      }
      chosenEdge = id;
      chosen = '';
      paintSelection();
      publish();
      pinnedEdge = id;
      if (event.detail === 0) showFocusedEdge(line);
      else showTip(id, event.clientX, event.clientY);
      return;
    }
    select('');
  });
  stage.addEventListener('focusin', event => {
    if (pinnedEdge) return;
    const line = event.target.closest('[data-edge]');
    if (line) {
      showFocusedEdge(line);
      return;
    }
    clearTip();
  });
  stage.addEventListener('focusout', event => {
    if (!pinnedEdge && event.target.closest('[data-edge]')) clearTip();
  });

  stage.addEventListener(
    'wheel',
    event => {
      if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      event.preventDefault();
      const rect = stage.getBoundingClientRect();
      zoomBy(
        Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * 0.0025),
        event.clientX - rect.left,
        event.clientY - rect.top
      );
    },
    { passive: false }
  );
  stage.addEventListener('keydown', event => {
    const edge = event.target.closest('[data-edge]');
    if (edge && ['Enter', ' '].includes(event.key)) {
      event.preventDefault();
      if (chosenEdge === edge.dataset.edge) select('');
      else {
        chosen = '';
        chosenEdge = edge.dataset.edge;
        paintSelection();
        pinnedEdge = chosenEdge;
        showFocusedEdge(edge);
        publish();
      }
      return;
    }
    const node = event.target.closest('.node');
    const move = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[
      event.key
    ];
    if (node && move) {
      event.preventDefault();
      event.stopPropagation();
      const id = node.dataset.id,
        p = positions.get(id),
        n = event.shiftKey ? 32 : 12;
      placePin(id, { x: p.x + (move[0] * n) / transform.k, y: p.y + (move[1] * n) / transform.k });
      return;
    }
    if (event.target !== stage) return;
    const delta = {
      ArrowLeft: [55, 0],
      ArrowRight: [-55, 0],
      ArrowUp: [0, 55],
      ArrowDown: [0, -55],
    }[event.key];
    if (delta) {
      event.preventDefault();
      transform.x += delta[0];
      transform.y += delta[1];
      manual = true;
      clearTip();
      applyTransform();
    } else if (['+', '=', '-', '0'].includes(event.key)) {
      event.preventDefault();
      if (event.key === '0') {
        fit();
        publish();
      } else zoomBy(event.key === '-' ? 0.83 : 1.2);
    }
  });

  function paintSelection() {
    for (const [id, node] of nodeButtons) node.classList.toggle('active', id === chosen);
    updateHighlight();
  }
  function select(id) {
    chosen = id && visible.has(id) ? id : '';
    chosenEdge = '';
    clearTip();
    paintSelection();
    publish();
  }
  function publish(home = false) {
    if (destroyed) return;
    const claimIds = [
      ...new Set([...edgeDetails.values()].flatMap(e => e.segments.map(s => s.record.id))),
    ];
    notify({
      home,
      snapshot: snapshot(),
      seed: root,
      selected: chosen,
      edge: edgeDetails.get(chosenEdge),
      expanded: [...expanded.keys()],
      visible: [...visible],
      ids: [...graph.ids],
      lines: drawnEdges,
      claimIds,
      lineCount: drawnEdges.length,
      toggle: !!(
        chosen &&
        (index.neighbourhood.get(chosen)?.lines.size || 0) > 0 &&
        (expanded.has(chosen) || canOpen(chosen))
      ),
      zoom: Math.round(transform.k * 100),
      notice: notice || hint,
    });
  }
  function snapshot() {
    const coordinates = new Map(
      [...graph.ids].map(id => [id, pinPositions.get(id) || positions.get(id)])
    );
    const state = {
      layoutVersion: 2,
      expanded: [...expanded.keys()],
      added: [...added],
      hidden: [...hidden].filter(id => graph.ids.has(id)),
    };
    return {
      positions: Object.fromEntries(coordinates),
      viewport: { zoom: transform.k, pan: { x: transform.x, y: transform.y } },
      branchState: state,
    };
  }
  function restart() {
    added.clear();
    hidden.clear();
    chosen = root;
    chosenEdge = '';
    resetModel();
    projectedLayout();
    notice = '已回到「' + items.get(root).name + '」。';
    render();
    fit('opening');
    publish(true);
  }
  function relayout() {
    const before = screenCenters(),
      paths = captureTraces(),
      next = new Map();
    for (const [id, p] of pinPositions) if (graph.ids.has(id)) next.set(id, p);
    if (!next.has(root)) next.set(root, fullLayout.get(root) || seedPoint);
    const lines = relations.filter(e => graph.edges.has(e.id));
    fillBranches(
      root,
      [...graph.ids].filter(id => !next.has(id)),
      next,
      lines,
      fullLayout
    );
    clearSightLines(
      next,
      items,
      lines,
      new Set([root, ...expanded.keys(), ...pinPositions.keys()]),
      fullLayout
    );
    fullLayout = next;
    projectedLayout();
    render();
    fit(expanded.size <= 1 ? 'opening' : 'fit');
    layoutBeforeBranch.clear();
    viewByBranch.clear();
    movedByBranch.clear();
    moveNodes(before, chosen || root, paths);
    notice = '已重新排列当前对象。';
    publish();
  }
  function setTypes(next, relation) {
    allowed.clear();
    next.forEach(k => allowed.add(k));
    config.relation = relation;
    notice = hint;
    reflowScope();
  }
  function removeSelection() {
    if (!chosen || chosen === root) return;
    config.pinned = config.pinned.filter(id => id !== chosen);
    pinPositions.delete(chosen);
    hidden.add(chosen);
    chosen = '';
    chosenEdge = '';
    notice = hint;
    reflowScope();
  }
  function findObject(id) {
    if (!items.has(id)) return;
    hidden.delete(id);
    if (!graph.ids.has(id)) {
      added.add(id);
      refreshGraph();
      const touching = adjacent
        .get(id)
        .map(e => otherEnd(e, id))
        .find(key => fullLayout.has(key));
      const base = fullLayout.get(touching) || fullLayout.get(root);
      fullLayout.set(id, freePoint(id, { x: base.x + 185, y: base.y + 70 }, fullLayout));
    }
    projectedLayout();
    render();
    select(id);
    containScene(id);
    applyTransform();
    publish();
    nodeButtons.get(id)?.focus({ preventScroll: true });
  }
  function openingFan() {
    const first = index.neighbourhood.get(root),
      lines = relations.filter(e => first.lines.has(e.id));
    if (!config.rosterCards) {
      fillBranches(root, first.ids, initial, lines);
      return;
    }
    const business = lines.filter(line => line.segments.some(s => s.layer !== 'project'));
    const original = new Set(business.flatMap(line => [line.from, line.to]));
    original.delete(root);
    fillBranches(
      root,
      [...first.ids].filter(id => original.has(id)),
      initial,
      business
    );
    for (const [id, card] of config.rosterCards || []) {
      const item = items.get(id);
      if (item) {
        item.w = card.width;
        item.h = card.height;
      }
    }
    // Keep the bearings of existing objects. Fit a wider team label into its nearest free space.
    for (const id of original) {
      if (!config.rosterCards?.has(id)) continue;
      const point = initial.get(id);
      initial.set(id, freePoint(id, point, initial));
    }
    placeProjectTeams(
      root,
      [...first.ids].filter(id => !initial.has(id)),
      initial,
      items,
      lines
    );
  }
  openingFan();
  resetModel();
  for (const id of config.pinned) {
    const p = config.positions?.[id] || initial.get(id);
    if (p && items.has(id)) pinPositions.set(id, p);
  }
  const saved = config.branchState;
  if (saved) {
    expanded = new Map(
      saved.expanded
        .filter(id => items.has(id) && (index.neighbourhood.get(id)?.lines.size || 0) > 0)
        .map(id => [id, null])
    );
    refreshGraph();
    for (const id of expanded.keys())
      if (id !== root) expanded.set(id, graph.discoveredBy.get(id) || root);
    chosen = (config.selected || []).find(id => graph.ids.has(id)) || '';
    const stored = config.positions || {},
      hasSavedView = !!config.viewport && Object.keys(stored).length > 0;
    if (hasSavedView) {
      const placed = new Map([...pinPositions].filter(([id]) => graph.ids.has(id)));
      if (!placed.has(root)) placed.set(root, stored[root] || seedPoint);
      updateVisibility();
      const currentVersion = saved.layoutVersion === 2;
      if (currentVersion && visible.size === graph.ids.size) {
        for (const id of graph.ids) if (stored[id]) placed.set(id, stored[id]);
      }
      // Legacy snapshots saved a separate position for every auto-placed card.
      // Keep pins and the first-hop bearings; allocate later branches afresh.
      const bearings = new Map(
        [...initial.keys()].filter(id => stored[id]).map(id => [id, stored[id]])
      );
      if (config.rosterCards && placed.size > 1) {
        const newTeams = adjacent
          .get(root)
          .filter(l => graph.edges.has(l.id) && l.segments.every(s => s.layer === 'project'))
          .map(l => otherEnd(l, root))
          .filter(id => !placed.has(id));
        placeProjectTeams(
          root,
          newTeams,
          placed,
          items,
          relations.filter(e => graph.edges.has(e.id))
        );
      }
      fillBranches(
        root,
        [...graph.ids].filter(id => !placed.has(id)),
        placed,
        relations.filter(e => graph.edges.has(e.id)),
        bearings
      );
      if (!currentVersion)
        clearSightLines(
          placed,
          items,
          relations.filter(e => graph.edges.has(e.id)),
          new Set([root, ...expanded.keys(), ...pinPositions.keys()]),
          bearings
        );
      fullLayout = placed;
      projectedLayout();
      if (currentVersion) {
        for (const id of visible) if (stored[id]) positions.set(id, stored[id]);
        transform = { k: config.viewport.zoom, x: config.viewport.pan.x, y: config.viewport.pan.y };
        viewPreset = 'scene';
        render();
        containScene(chosen || root);
        applyTransform();
      } else {
        render();
        fit(expanded.size <= 1 ? 'opening' : 'fit');
      }
    } else {
      projectedLayout();
      render();
      fit('opening');
    }
  } else {
    projectedLayout();
    render();
    fit('opening');
  }
  let lastW = viewport.clientWidth,
    lastH = viewport.clientHeight;
  const observer = new ResizeObserver(() => {
    const w = viewport.clientWidth,
      h = viewport.clientHeight;
    if (!w || !h || (w === lastW && h === lastH)) return;
    if (viewPreset === 'opening' || viewPreset === 'fit') fit(viewPreset);
    else {
      transform.x += (w - lastW) / 2;
      transform.y += (h - lastH) / 2;
      containScene(chosen || root);
      applyTransform();
    }
    lastW = w;
    lastH = h;
    publish();
  });
  observer.observe(viewport);
  publish();
  function resizeRosters(focus) {
    const changed = new Set();
    for (const [id, card] of config.rosterCards) {
      const item = items.get(id);
      if (!item) continue;
      if (item.w !== card.width || item.h !== card.height) changed.add(id);
      item.w = card.width;
      item.h = card.height;
    }
    const placed = new Map([...pinPositions].filter(([id]) => graph.ids.has(id)));
    for (const id of graph.ids) {
      if (!placed.has(id) && !changed.has(id))
        placed.set(id, positions.get(id) || fullLayout.get(id));
    }
    for (const id of changed) {
      if (!graph.ids.has(id) || placed.has(id)) continue;
      const original = initial.get(id),
        point = positions.get(id) || fullLayout.get(id);
      placed.set(
        id,
        freePoint(id, config.rosterCards.get(id).open ? point : original || point, placed)
      );
    }
    positions = placed;
    fullLayout = new Map(placed);
    layoutBeforeBranch.clear();
    movedByBranch.clear();
    viewByBranch.clear();
    if (focus && visible.has(focus)) {
      chosen = focus;
      chosenEdge = '';
    }
    render();
    if (!manual && !pinPositions.size) fit();
    else applyTransform();
    publish();
  }
  return {
    isBranchCanvas: true,
    resizeRosters,
    snapshot,
    fit() {
      clearTip();
      fit();
      publish();
    },
    zoom: zoomBy,
    restart,
    relayout,
    select,
    findObject,
    setTypes,
    removeSelection,
    toggle(id) {
      if (id && (expanded.has(id) || canOpen(id))) toggleBranch(id);
    },
    ensureVisible: findObject,
    layout: relayout,
    pin: togglePin,
    destroy() {
      destroyed = true;
      cancelAnimationFrame(motionFrame);
      observer.disconnect();
    },
  };
}
