import cytoscape from '../vendor/cytoscape.esm.min.mjs';

// Break only at word boundaries; keep short Latin phrases and bracketed qualifiers together.
// Measurements come from the rendered font, not character counts. The source name is never changed.
const words = new Intl.Segmenter('zh', { granularity: 'word' });
const latinWord =
  /[\p{Script=Latin}\p{Number}][\p{Script=Latin}\p{Mark}\p{Number}]*(?:[-+./'’][\p{Script=Latin}\p{Mark}\p{Number}]+)*/gu;
const latinPhrase =
  /[\p{Script=Latin}\p{Number}][\p{Script=Latin}\p{Mark}\p{Number}]*(?:[-+./'’][\p{Script=Latin}\p{Mark}\p{Number}]+)*(?: +[\p{Script=Latin}\p{Number}][\p{Script=Latin}\p{Mark}\p{Number}]*(?:[-+./'’][\p{Script=Latin}\p{Mark}\p{Number}]+)*)+/gu;
export function wrapNetworkLabel(value, measure, maxWidth) {
  const text = String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!text) return { label: '', lines: [], width: 0 };
  const phrases = [
    ...text.matchAll(latinPhrase),
    ...text.matchAll(/（[^（）]*）|\([^()]*\)|【[^【】]*】|\[[^\[\]]*\]/gu),
  ].filter(match => measure(match[0]) <= maxWidth);
  const protectedRanges = [...text.matchAll(latinWord), ...phrases].map(match => [
    match.index,
    match.index + match[0].length,
  ]);
  const breaks = [
    0,
    ...Array.from(words.segment(text), part => part.index).filter(
      index =>
        index > 0 &&
        !protectedRanges.some(([start, end]) => index > start && index < end) &&
        !/[（(【\[《「『“‘]$/u.test(text.slice(0, index).trimEnd()) &&
        !/^[，。、；：！？,.!?;:）)】\]》」』”’%％]/u.test(text.slice(index).trimStart())
    ),
    text.length,
  ];
  // An indivisible word can widen the node. Never truncate it or split its letters.
  const widthLimit = Math.max(
    maxWidth,
    ...breaks.slice(1).map((end, i) => measure(text.slice(breaks[i], end).trim()))
  );
  const best = Array(breaks.length);
  best[breaks.length - 1] = { lines: [], cost: 0 };
  for (let i = breaks.length - 2; i >= 0; i--) {
    for (let j = i + 1; j < breaks.length; j++) {
      const line = text.slice(breaks[i], breaks[j]).trim();
      if (!line) continue;
      const width = measure(line);
      if (width > widthLimit + 0.01) break;
      const tail = best[j];
      if (!tail) continue;
      const lines = [line, ...tail.lines],
        cost = width * width + tail.cost;
      // Minimise line count first, then balance widths to avoid orphaned final characters.
      if (
        !best[i] ||
        lines.length < best[i].lines.length ||
        (lines.length === best[i].lines.length && cost < best[i].cost)
      )
        best[i] = { lines, cost };
    }
  }
  const lines = best[0]?.lines || [text];
  return { label: lines.join('\n'), lines, width: Math.ceil(Math.max(...lines.map(measure))) };
}

export function networkLayoutBudget(nodeCount = 0) {
  return {
    quality: nodeCount > 100 ? 'default' : 'proof',
    numIter: nodeCount > 300 ? 900 : nodeCount > 100 ? 1200 : 2500,
    collisionPasses: nodeCount > 300 ? 80 : 300,
  };
}

// Separate measured node/label boxes after the force layout. Links and semantic grouping stay unchanged.
export function separateNetworkBoxes(
  boxes,
  gap = 16,
  maxPasses = networkLayoutBudget(boxes.length).collisionPasses
) {
  const placed = boxes.map(box => ({ ...box }));
  for (let pass = 0; pass < maxPasses; pass++) {
    let collisions = 0;
    for (let i = 0; i < placed.length; i++)
      for (let j = i + 1; j < placed.length; j++) {
        const a = placed[i],
          b = placed[j],
          dx = b.x - a.x,
          dy = b.y - a.y;
        const overlapX = (a.width + b.width) / 2 + gap - Math.abs(dx),
          overlapY = (a.height + b.height) / 2 + gap - Math.abs(dy);
        if (overlapX <= 0.01 || overlapY <= 0.01) continue;
        collisions++;
        if (overlapX < overlapY) {
          const shift = ((overlapX + 0.1) / 2) * (dx < 0 ? -1 : 1);
          a.x -= shift;
          b.x += shift;
        } else {
          const shift = ((overlapY + 0.1) / 2) * (dy < 0 ? -1 : 1);
          a.y -= shift;
          b.y += shift;
        }
      }
    if (!collisions) break;
  }
  return placed;
}

// Fast spatial-grid cleanup when a dense graph (>100 nodes) still has residual overlap after bounded passes.
function spreadResidualOverlaps(boxes, gap = 22) {
  const placed = boxes.map(box => ({ ...box }));
  if (placed.length < 2) return placed;
  for (let pass = 0; pass < 40; pass++) {
    let moved = 0;
    const cellW = 240,
      cellH = 120;
    const grid = new Map();
    for (let i = 0; i < placed.length; i++) {
      const b = placed[i];
      const minX = Math.floor((b.x - b.width / 2 - gap) / cellW);
      const maxX = Math.floor((b.x + b.width / 2 + gap) / cellW);
      const minY = Math.floor((b.y - b.height / 2 - gap) / cellH);
      const maxY = Math.floor((b.y + b.height / 2 + gap) / cellH);
      for (let gx = minX; gx <= maxX; gx++) {
        for (let gy = minY; gy <= maxY; gy++) {
          const key = gx + ',' + gy;
          let bucket = grid.get(key);
          if (!bucket) {
            bucket = [];
            grid.set(key, bucket);
          }
          bucket.push(i);
        }
      }
    }
    const checked = new Set();
    for (const bucket of grid.values()) {
      for (let aIdx = 0; aIdx < bucket.length; aIdx++) {
        for (let bIdx = aIdx + 1; bIdx < bucket.length; bIdx++) {
          const i = bucket[aIdx],
            j = bucket[bIdx];
          const pairKey = i < j ? i * 65536 + j : j * 65536 + i;
          if (checked.has(pairKey)) continue;
          checked.add(pairKey);
          const a = placed[i],
            b = placed[j];
          const dx = b.x - a.x,
            dy = b.y - a.y;
          const overlapX = (a.width + b.width) / 2 + gap - Math.abs(dx),
            overlapY = (a.height + b.height) / 2 + gap - Math.abs(dy);
          if (overlapX <= 0.1 || overlapY <= 0.1) continue;
          moved++;
          if (overlapX < overlapY) {
            const shift = ((overlapX + 1) / 2) * (dx < 0 ? -1 : 1);
            a.x -= shift;
            b.x += shift;
          } else {
            const shift = ((overlapY + 1) / 2) * (dy < 0 ? -1 : 1);
            a.y -= shift;
            b.y += shift;
          }
        }
      }
    }
    if (!moved) break;
  }
  return placed;
}

function sanitizeCytoscapeFontFamily(raw) {
  const cleaned = String(raw || '')
    .replace(/'/g, '"')
    .replace(/[^a-zA-Z0-9_\- ,"]/g, '')
    .trim();
  return cleaned || 'sans-serif';
}

function ensureCytoscapeCspGuard() {
  if (typeof document === 'undefined' || !document.head) return;
  if (!document.getElementById('__________cytoscape_stylesheet')) {
    const marker = document.createElement('meta');
    marker.id = '__________cytoscape_stylesheet';
    marker.name = 'cytoscape-stylesheet-external';
    marker.content = 'relation-canvas.css';
    document.head.appendChild(marker);
  }
}

// View positions are disposable; only published relationships define the network.
const views = new Map();
export function mountNetwork(
  container,
  graph,
  {
    key,
    selected = '',
    emphasis = [],
    onSelect = () => {},
    onEdge = () => {},
    initial = null,
    labels: labelMode = 'smart',
    selectedEdge = '',
    pinned = [],
    onDragPin = null,
    onChange = () => {},
  }
) {
  ensureCytoscapeCspGuard();
  const css = getComputedStyle(container),
    token = name => css.getPropertyValue(name).trim(),
    size = name => parseFloat(token(`--network-${name}`));
  const primary = token('--primary'),
    ink = token('--text'),
    muted = token('--text-muted'),
    surface = token('--surface'),
    family = token('--font'),
    cyFamily = sanitizeCytoscapeFontFamily(family);
  const fontSize = size('font'),
    lineHeight = size('line'),
    paddingX = size('padding-x'),
    paddingY = size('padding-y');
  const context = document.createElement('canvas').getContext('2d');
  const measure = (font, weight) => text => {
    context.font = `${weight} ${font}px ${family}`;
    return context.measureText(text).width;
  };
  // Reserve the widest supported weight so highlighting never changes layout or wrapping.
  const nodeMeasure = measure(fontSize, 600),
    edgeFont = size('edge-font'),
    edgeMeasure = measure(edgeFont, 400);
  const labels = graph.nodes.map(n => {
    const person = n.kind === 'person',
      role = n.kind === 'role',
      unit = n.kind === 'orgUnit';
    const label = wrapNetworkLabel(
      n.name,
      nodeMeasure,
      size(person ? 'person-label-width' : 'label-width')
    );
    const textHeight = label.lines.length * lineHeight;
    const width = person
      ? size('avatar')
      : Math.max(
          size(unit ? 'unit-width' : role ? 'role-width' : 'node-width'),
          (label.width + 2 * paddingX) * (unit ? 2 : 1)
        );
    const height = person
      ? size('avatar')
      : Math.max(
          size(unit ? 'unit-height' : role ? 'role-height' : 'node-height'),
          (textHeight + 2 * paddingY) * (unit ? 2 : 1)
        );
    return {
      label: label.label,
      labelWidth: label.width + 2,
      width,
      height,
      cornerRadius: role ? height / 2 : 6,
    };
  });
  const geometry = JSON.stringify(graph.nodes.map((n, i) => [n.id, n.kind, n.shape, labels[i]]));
  const nodeBoxes = new Map(graph.nodes.map((node, i) => [node.id, labels[i]]));
  const cached = initial
      ? {
          positions: initial.positions || {},
          zoom: initial.viewport?.zoom,
          pan: initial.viewport?.pan,
        }
      : views.get(key),
    saved = cached && graph.nodes.some(n => cached.positions?.[n.id]) ? cached : null;
  const initialImage = name =>
    'data:image/svg+xml;charset=utf-8,' +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><text x="20" y="26" text-anchor="middle" font-family="sans-serif" font-size="17" fill="${ink}">${String(
        name
      )
        .slice(0, 1)
        .replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])}</text></svg>`
    );
  const elements = [
    ...graph.nodes.map((n, i) => ({
      data: {
        id: n.id,
        ...labels[i],
        kind: n.kind,
        shape: n.shape || 'round-rectangle',
        initial: n.kind === 'person' ? initialImage(n.name) : '',
      },
      position:
        saved?.positions[n.id] ||
        (() => {
          const edge = graph.edges.find(
              e =>
                (e.from === n.id && saved?.positions[e.to]) ||
                (e.to === n.id && saved?.positions[e.from])
            ),
            anchor = edge && saved.positions[edge.from === n.id ? edge.to : edge.from];
          return anchor
            ? { x: anchor.x + 180 * Math.cos(i * 2.4), y: anchor.y + 180 * Math.sin(i * 2.4) }
            : { x: (i % 8) * 200, y: Math.floor(i / 8) * 160 };
        })(),
    })),
    ...graph.edges.map(e => {
      const label = wrapNetworkLabel(e.label, edgeMeasure, size('edge-label-width'));
      // Self-links need control points outside the measured node, including wide type labels.
      const box = nodeBoxes.get(e.from),
        loopDistance = Math.max(box?.width || 0, box?.height || 0) / 2 + paddingX * 2;
      return {
        classes: e.from === e.to ? 'self-loop' : '',
        data: {
          id: e.id,
          source: e.from,
          target: e.to,
          networkLabel: label.label,
          labelWidth: label.width + 2,
          loopDistance,
        },
      };
    }),
  ];
  const cy = cytoscape({
    container,
    elements,
    layout: { name: 'preset' },
    minZoom: 0.08,
    maxZoom: 2.5,
    pixelRatio: Math.min(devicePixelRatio || 1, 2),
    boxSelectionEnabled: true,
    autounselectify: false,
    selectionType: 'additive',
    style: [
      {
        selector: 'node',
        style: {
          label: 'data(label)',
          shape: 'data(shape)',
          'corner-radius': 'data(cornerRadius)',
          width: 'data(width)',
          height: 'data(height)',
          'background-color': surface,
          'border-color': token('--control-border'),
          'border-width': 1.2,
          'outline-width': 0,
          'outline-offset': 0,
          color: ink,
          'font-family': cyFamily,
          'font-size': fontSize,
          'line-height': lineHeight / fontSize,
          'font-weight': 500,
          'text-valign': 'center',
          'text-halign': 'center',
          'text-wrap': 'wrap',
          'text-overflow-wrap': 'whitespace',
          'text-max-width': 'data(labelWidth)',
          'overlay-opacity': 0,
        },
      },
      { selector: 'node[kind="role"]', style: { shape: 'round-rectangle' } },
      { selector: 'node[kind="orgUnit"]', style: { shape: 'diamond' } },
      {
        selector: 'node[kind="person"]',
        style: {
          shape: 'ellipse',
          'background-image': 'data(initial)',
          'background-fit': 'contain',
          'background-color': token('--surface-secondary'),
          'border-color': token('--control-border'),
          'text-valign': 'bottom',
          'text-margin-y': 6,
          'font-weight': 400,
          'text-background-color': surface,
          'text-background-opacity': 0.88,
          'text-background-padding': 2,
        },
      },
      {
        selector: 'edge',
        style: {
          width: 1.5,
          'line-color': muted,
          'target-arrow-color': muted,
          'target-arrow-shape': 'triangle',
          'arrow-scale': 0.7,
          'curve-style': 'bezier',
          opacity: 0.45,
          label: '',
          'font-family': cyFamily,
          'font-size': edgeFont,
          'line-height': lineHeight / edgeFont,
          color: muted,
          'text-background-color': surface,
          'text-background-opacity': 1,
          'text-background-padding': 3,
          'text-rotation': 'none',
          'text-wrap': 'wrap',
          'text-overflow-wrap': 'whitespace',
          'text-max-width': 'data(labelWidth)',
        },
      },
      {
        selector: 'edge.self-loop',
        style: {
          'control-point-step-size': 'data(loopDistance)',
          'loop-direction': '-45deg',
          'loop-sweep': '-70deg',
        },
      },
      { selector: '.dimmed', style: { opacity: 0.12 } },
      {
        selector: 'node.emphasized',
        style: { 'background-color': token('--primary-soft'), 'font-weight': 600 },
      },
      {
        selector: 'edge.connected',
        style: { opacity: 1, width: 2, 'line-color': primary, 'target-arrow-color': primary },
      },
      {
        selector: 'edge.show-label, edge.hovered',
        style: { label: 'data(networkLabel)', opacity: 0.9 },
      },
      {
        selector: 'edge.rule-selected',
        style: {
          label: 'data(networkLabel)',
          opacity: 1,
          'line-color': primary,
          'target-arrow-color': primary,
          width: 3,
          color: ink,
        },
      },
      {
        selector: 'node.focused',
        style: {
          'outline-color': primary,
          'outline-width': 3,
          'outline-offset': 4,
          'outline-opacity': 1,
        },
      },
      {
        selector: 'node.dimmed',
        style: {
          color: muted,
          'border-color': token('--control-border'),
          'background-color': token('--surface-secondary'),
          'font-weight': 400,
        },
      },
      {
        selector: 'edge.dimmed',
        style: {
          'line-color': token('--control-border'),
          'target-arrow-color': token('--control-border'),
          opacity: 0.12,
        },
      },
      {
        selector: 'node.hovered',
        style: { 'border-color': token('--text-secondary'), 'border-width': 1.5 },
      },
    ],
  });
  const highlight = id => {
    cy.batch(() => {
      cy.elements().removeClass('dimmed connected focused emphasized hovered show-label');
      const targets = cy.nodes().filter(n => emphasis.includes(n.data('kind')));
      targets.addClass('emphasized');
      const wanted = Array.isArray(id) ? id : [id],
        node = cy.nodes().filter(n => wanted.includes(n.id()));
      if (node.length) {
        const near = node.closedNeighborhood();
        cy.elements().difference(near).addClass('dimmed');
        near.addClass('connected');
        if (near.edges().length <= 12) near.edges().addClass('show-label');
        node.addClass('focused');
      }
    });
  };
  const fit = elements => {
    const box = (elements || cy.elements()).boundingBox();
    const w = cy.width(),
      h = cy.height(),
      zoom = Math.max(
        0.08,
        Math.min(1.25, (w - 80) / Math.max(box.w, 1), (h - 80) / Math.max(box.h, 1))
      );
    cy.zoom(zoom);
    cy.pan({ x: w / 2 - (box.x1 + box.w / 2) * zoom, y: h / 2 - (box.y1 + box.h / 2) * zoom });
  };
  // Pack only disconnected components. This changes position, never relationships.
  const packComponents = () => {
    const parts = cy
      .elements()
      .components()
      .map(elements => ({ elements, box: elements.boundingBox({ includeLabels: true }) }))
      .sort((a, b) => b.box.h - a.box.h || b.box.w - a.box.w);
    if (parts.length < 2) return;
    const gap = 28,
      area = parts.reduce((sum, p) => sum + (p.box.w + gap) * (p.box.h + gap), 0),
      widest = Math.max(...parts.map(p => p.box.w)),
      ideal = Math.sqrt((area * cy.width()) / cy.height());
    let best;
    for (let step = 0; step <= 30; step++) {
      const limit = Math.max(widest, ideal * 0.65) + step * ideal * 0.04,
        rows = [],
        positions = [];
      for (const part of parts) {
        let row = rows.find(r => r.x + part.box.w <= limit);
        if (!row) {
          row = { x: 0, y: rows.reduce((y, r) => y + r.h + gap, 0), h: part.box.h };
          rows.push(row);
        }
        positions.push({ part, x: row.x, y: row.y });
        row.x += part.box.w + gap;
      }
      const width = Math.max(...rows.map(r => r.x - gap)),
        height = rows.at(-1).y + rows.at(-1).h,
        score = Math.min((cy.width() - 80) / width, (cy.height() - 80) / height);
      if (!best || score > best.score) best = { positions, score };
    }
    cy.batch(() =>
      best.positions.forEach(({ part, x, y }) =>
        part.elements.nodes().shift({ x: x - part.box.x1, y: y - part.box.y1 })
      )
    );
  };
  const layout = (mode = 'free') => {
    if (!cy.nodes().length) return;
    const fixed = Object.fromEntries(
      pinned
        .filter(id => cy.getElementById(id).length)
        .map(id => [id, { ...cy.getElementById(id).position() }])
    );
    const isRules = String(key || '').startsWith('rules-');
    const isDense = graph.nodes.length > 80;
    const budget = networkLayoutBudget(graph.nodes.length);
    cy.elements().removeClass('dimmed connected focused');
    cy.layout(
      mode === 'hierarchy'
        ? { name: 'breadthfirst', directed: true, spacingFactor: 1.5, fit: false, animate: false }
        : {
            name: 'fcose',
            ...(Object.keys(fixed).length
              ? {
                  fixedNodeConstraint: Object.entries(fixed).map(([nodeId, position]) => ({
                    nodeId,
                    position,
                  })),
                }
              : {}),
            quality: budget.quality,
            animate: false,
            randomize: true,
            nodeDimensionsIncludeLabels: true,
            packComponents: false,
            nodeRepulsion: () => (isRules ? 12000 : isDense ? 9500 : 4500),
            idealEdgeLength: () => (isRules ? 140 : isDense ? 115 : 64),
            tilingPaddingVertical: isDense ? 36 : 24,
            tilingPaddingHorizontal: isDense ? 40 : 28,
            tile: true,
            numIter: budget.numIter,
            fit: false,
            padding: 40,
          }
    ).run();
    const boxes = cy.nodes().map(node => {
      const box = node.boundingBox({ includeLabels: true });
      return {
        id: node.id(),
        x: (box.x1 + box.x2) / 2,
        y: (box.y1 + box.y2) / 2,
        width: box.w,
        height: box.h,
        offsetX: (box.x1 + box.x2) / 2 - node.position('x'),
        offsetY: (box.y1 + box.y2) / 2 - node.position('y'),
      };
    });
    const gap = isDense ? 24 : 16;
    const separated = isDense
      ? spreadResidualOverlaps(separateNetworkBoxes(boxes, gap), gap)
      : separateNetworkBoxes(boxes, gap);
    cy.batch(() =>
      separated.forEach(box =>
        cy.getElementById(box.id).position({ x: box.x - box.offsetX, y: box.y - box.offsetY })
      )
    );
    packComponents();
    cy.batch(() => Object.entries(fixed).forEach(([id, p]) => cy.getElementById(id).position(p)));
    fit();
    highlight(selected);
  };
  if (saved) {
    if (saved.zoom) cy.zoom(saved.zoom);
    if (saved.pan) cy.pan(saved.pan);
    else fit();
  } else {
    layout();
    if (onDragPin && cy.nodes().length && cy.zoom() < 0.85) {
      const ids = Array.isArray(selected) ? selected : [selected];
      const start =
        ids
          .filter(Boolean)
          .map(id => cy.getElementById(id))
          .find(node => node.length) || cy.nodes().max(node => node.degree(false)).ele;
      cy.zoom(0.85);
      cy.center(start);
    }
  }
  highlight(selected);
  if (!onDragPin) for (const id of pinned) cy.getElementById(id).lock();
  const snapshot = () => ({
    positions: Object.fromEntries(cy.nodes().map(n => [n.id(), { ...n.position() }])),
    viewport: { zoom: cy.zoom(), pan: { ...cy.pan() } },
  });
  const updateLabels = () => {
    cy.nodes().style('text-opacity', labelMode === 'all' || cy.zoom() > 0.3 ? 1 : 0);
    cy.nodes('.focused,.connected').style('text-opacity', 1);
    if (labelMode === 'all') cy.edges().addClass('show-label');
  };
  updateLabels();
  if (selectedEdge) cy.getElementById(selectedEdge).addClass('rule-selected');
  let labelFrame = 0,
    changeTimer = 0;
  const scheduleLabelUpdate = () => {
    if (labelFrame) return;
    const schedule =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : fn => setTimeout(fn, 16);
    labelFrame = schedule(() => {
      labelFrame = 0;
      if (!cy.destroyed()) updateLabels();
    });
  };
  const scheduleViewportPersist = () => {
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      changeTimer = 0;
      if (!cy.destroyed()) onChange({ viewport: { zoom: cy.zoom(), pan: { ...cy.pan() } } });
    }, 250);
  };
  cy.on('zoom pan', () => {
    scheduleLabelUpdate();
    scheduleViewportPersist();
  });
  cy.on('dragfree', () => {
    clearTimeout(changeTimer);
    changeTimer = 0;
    updateLabels();
    onChange(snapshot());
  });
  if (onDragPin)
    cy.on('dragfree', 'node', event => {
      const id = event.target.id();
      pinned = [...new Set([...pinned, id])];
      onChange(snapshot());
      onDragPin(id);
    });
  cy.on('tap', 'node', e => {
    const previous = Array.isArray(selected) ? selected : selected ? [selected] : [],
      id = e.target.id();
    selected = e.originalEvent?.shiftKey
      ? previous.includes(id)
        ? previous.filter(x => x !== id)
        : [...previous, id]
      : [id];
    highlight(selected);
    updateLabels();
    onSelect(selected);
  });
  cy.on('boxselect', () => {
    selected = cy.nodes(':selected').map(n => n.id());
    highlight(selected);
    updateLabels();
    onSelect(selected);
  });
  cy.on('tap', 'edge', e => onEdge(e.target.id()));
  cy.on('tap', e => {
    if (e.target === cy) {
      selected = [];
      highlight([]);
      onSelect([]);
    }
  });
  cy.on('mouseover', 'node', e => {
    container.style.cursor = 'pointer';
    if (!e.target.hasClass('focused') && !e.target.hasClass('dimmed')) e.target.addClass('hovered');
  });
  cy.on('mouseout', 'node', e => {
    container.style.cursor = 'grab';
    e.target.removeClass('hovered');
  });
  cy.on('mouseover', 'edge', event => {
    container.style.cursor = 'pointer';
    event.target.addClass('hovered');
  });
  cy.on('mouseout', 'edge', event => {
    container.style.cursor = 'grab';
    event.target.removeClass('hovered');
  });
  let viewportWidth = cy.width();
  const resize = new ResizeObserver(() => {
    cy.resize();
    const width = cy.width();
    viewportWidth = width;
  });
  resize.observe(container);
  const zoomBy = factor =>
    cy.zoom({
      level: Math.max(0.08, Math.min(2.5, cy.zoom() * factor)),
      renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 },
    });
  container.addEventListener('keydown', e => {
    if (e.target !== container) return;
    const moves = {
      ArrowLeft: { x: 60, y: 0 },
      ArrowRight: { x: -60, y: 0 },
      ArrowUp: { x: 0, y: 60 },
      ArrowDown: { x: 0, y: -60 },
    };
    if (moves[e.key]) {
      e.preventDefault();
      cy.panBy(moves[e.key]);
    }
    if (['+', '=', '-', '0', 'Escape'].includes(e.key)) {
      e.preventDefault();
      if (e.key === '0') fit();
      else if (e.key === 'Escape') {
        selected = [];
        highlight([]);
        onSelect([]);
      } else zoomBy(e.key === '-' ? 0.8 : 1.25);
    }
  });
  return {
    snapshot,
    pin(ids) {
      pinned = ids;
      cy.nodes().unlock();
      if (!onDragPin) for (const id of ids) cy.getElementById(id).lock();
    },
    select(id) {
      selected = id;
      highlight(id);
    },
    setHighlight(id, kinds = []) {
      selected = id;
      emphasis = kinds;
      highlight(id);
    },
    ensureVisible(id) {
      const node = cy.getElementById(id);
      if (!node.length) return;
      const b = node.renderedBoundingBox(),
        w = cy.width(),
        h = cy.height();
      const x = b.x1 < 24 ? 24 - b.x1 : b.x2 > w - 24 ? w - 24 - b.x2 : 0,
        y = b.y1 < 24 ? 24 - b.y1 : b.y2 > h - 24 ? h - 24 - b.y2 : 0;
      if (x || y) cy.panBy({ x, y });
    },
    zoom: zoomBy,
    fit,
    focus(id) {
      const node = cy.getElementById(id);
      if (!node.length) return;
      fit(node.closedNeighborhood());
      if (cy.zoom() < 0.85) {
        cy.zoom(0.85);
        cy.center(node);
      }
    },
    layout,
    destroy() {
      if (labelFrame && typeof cancelAnimationFrame === 'function')
        cancelAnimationFrame(labelFrame);
      labelFrame = 0;
      if (changeTimer) {
        clearTimeout(changeTimer);
        changeTimer = 0;
        if (!cy.destroyed()) onChange(snapshot());
      }
      views.set(key, {
        geometry,
        positions: Object.fromEntries(cy.nodes().map(n => [n.id(), { ...n.position() }])),
        zoom: cy.zoom(),
        pan: { ...cy.pan() },
        width: cy.width(),
      });
      resize.disconnect();
      cy.destroy();
    },
  };
}
