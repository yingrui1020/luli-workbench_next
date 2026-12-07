// Allocate space for a whole neighbourhood before routing its edges. Card sizes
// are in graph coordinates; the camera fits the result after placement.
import { cardBoundary, fractionInside } from './relation-paths.mjs';

function bounds(point, item, pad = 0) {
  return {
    l: point.x - item.w / 2 - pad,
    r: point.x + item.w / 2 + pad,
    t: point.y - item.h / 2 - pad,
    b: point.y + item.h / 2 + pad,
  };
}
const overlaps = (a, b) => a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;
const angle = (a, b) => Math.atan2(b.y - a.y, b.x - a.x);
const turn = t => Math.atan2(Math.sin(t), Math.cos(t));
function wire(id, p, other, q, items) {
  return {
    id,
    other,
    a: cardBoundary(p, q, items.get(id)),
    b: cardBoundary(q, p, items.get(other)),
  };
}
function crossingFraction(a, b) {
  const u = a.b.x - a.a.x,
    v = a.b.y - a.a.y,
    w = b.b.x - b.a.x,
    z = b.b.y - b.a.y;
  const det = u * z - v * w;
  if (Math.abs(det) < 0.001) return null;
  const x = b.a.x - a.a.x,
    y = b.a.y - a.a.y,
    t = (x * z - y * w) / det,
    s = (x * v - y * u) / det;
  return t > 0 && t < 1 && s > 0 && s < 1 ? t : null;
}
const crosses = (a, b) => crossingFraction(a, b) !== null;
function surroundings(id, placed, items, edges) {
  const linked = new Set(),
    lines = [],
    boxes = new Map();
  for (const [key, p] of placed) if (key !== id) boxes.set(key, bounds(p, items.get(key), 6));
  for (const { from, to } of edges) {
    if (from === to) continue;
    if (from === id && placed.has(to)) linked.add(to);
    else if (to === id && placed.has(from)) linked.add(from);
    else if (placed.has(from) && placed.has(to))
      lines.push(wire(from, placed.get(from), to, placed.get(to), items));
  }
  return { linked, lines, boxes };
}
function conflictsAt(id, p, context, placed, items) {
  const box = bounds(p, items.get(id), 6);
  let faults = 0;
  for (const b of context.boxes.values()) if (overlaps(box, b)) return Infinity;
  for (const l of context.lines) if (fractionInside(l.a, l.b, box) > 0) faults += 4;
  for (const other of context.linked) {
    const w = wire(id, p, other, placed.get(other), items);
    for (const [key, b] of context.boxes)
      if (key !== other && fractionInside(w.a, w.b, b) > 0) faults += 4;
    for (const l of context.lines)
      if (l.id !== other && l.other !== other && crosses(l, w)) faults++;
  }
  return faults;
}
// Fit extra project teams between existing spokes without spreading the original graph.
export function placeProjectTeams(root, ids, placed, items, edges) {
  if (!ids.length) return;
  if (placed.size < 4 || ids.length > 32) {
    placeFan(root, ids, placed, items, edges);
    return;
  }
  const center = placed.get(root),
    boxes = [...placed].map(([id, p]) => bounds(p, items.get(id)));
  const rx = Math.max(160, ...boxes.map(b => Math.max(center.x - b.l, b.r - center.x)));
  const ry = Math.max(90, ...boxes.map(b => Math.max(center.y - b.t, b.b - center.y)));
  ids.forEach((id, i) => {
    const context = surroundings(id, placed, items, edges),
      aim = (2 * Math.PI * (i + 0.5)) / ids.length;
    let best,
      cost = Infinity;
    for (let step = 0; step < 11; step++)
      for (let ray = 0; ray < 80; ray++) {
        const a = (ray * Math.PI) / 40,
          r = 0.48 + step * 0.09;
        const p = { x: center.x + Math.cos(a) * rx * r, y: center.y + Math.sin(a) * ry * r };
        const box = bounds(p, items.get(id), 6);
        const extraX = Math.max(0, center.x - rx - box.l, box.r - center.x - rx),
          extraY = Math.max(0, center.y - ry - box.t, box.b - center.y - ry);
        const scaleLoss = Math.max(extraX / rx, extraY / ry);
        const score = scaleLoss * 16000 + Math.abs(turn(a - aim)) * 18 + Math.abs(r - 0.8) * 12;
        if (score >= cost) continue;
        const total = score + conflictsAt(id, p, context, placed, items) * 240;
        if (total < cost) {
          best = p;
          cost = total;
        }
      }
    if (best) placed.set(id, best);
    else placeFan(root, [id], placed, items, edges);
  });
}
// A shared object belongs in sight of both branches. Evaluate its entire set
// of real links, including the previous branch, before adding new neighbours.
export function bridgePosition(id, hub, original, preferred, placed, items, edges) {
  const here = placed.get(hub),
    context = surroundings(id, placed, items, edges),
    linked = context.linked;
  let best,
    bestCost = Infinity;
  function consider(p) {
    let cost = 2000 * conflictsAt(id, p, context, placed, items);
    cost +=
      0.53 * Math.hypot(p.x - original.x, p.y - original.y) +
      0.35 * Math.hypot(p.x - preferred.x, p.y - preferred.y);
    for (const other of linked) {
      const q = placed.get(other);
      cost += 0.14 * Math.hypot(p.x - q.x, p.y - q.y);
    }
    if (cost < bestCost) {
      best = p;
      bestCost = cost;
    }
  }
  consider(preferred);
  consider(original);
  for (const other of linked) {
    if (other === hub) continue;
    const q = placed.get(other),
      dx = q.x - here.x,
      dy = q.y - here.y,
      len = Math.max(1, Math.hypot(dx, dy));
    for (const t of [0.24, 0.35, 0.46, 0.57, 0.68, 0.78])
      for (const offset of [0, 32, 56, 84, 118, 160])
        for (const sign of [-1, 1]) {
          consider({
            x: here.x + t * dx - (sign * offset * dy) / len,
            y: here.y + t * dy + (sign * offset * dx) / len,
          });
        }
  }
  return best;
}
// An extra link between already visible branches can cut across an older
// spoke. Move only a card involved in a conflict, only when the number of
// obstructions/crossings decreases. Keep hubs, manual pins and distant cards.
export function clearSightLines(placed, items, edges, locked, previous) {
  if (edges.length < 2 || edges.length > 180) return;
  for (let pass = 0; pass < 3; pass++) {
    const wires = edges
      .filter(e => e.from !== e.to)
      .map(e => wire(e.from, placed.get(e.from), e.to, placed.get(e.to), items));
    const cards = [...placed].map(([id, p]) => [id, bounds(p, items.get(id), 5)]);
    const involved = new Set();
    for (let i = 0; i < wires.length; i++) {
      const w = wires[i];
      for (const [id, b] of cards)
        if (id !== w.id && id !== w.other && fractionInside(w.a, w.b, b) > 0) {
          involved.add(id);
          involved.add(w.id);
          involved.add(w.other);
        }
      for (let j = i + 1; j < wires.length; j++) {
        const v = wires[j];
        if (
          w.id === v.id ||
          w.id === v.other ||
          w.other === v.id ||
          w.other === v.other ||
          !crosses(w, v)
        )
          continue;
        for (const id of [w.id, w.other, v.id, v.other]) involved.add(id);
      }
    }
    let changed = false;
    for (const id of involved) {
      if (locked.has(id)) continue;
      const at = placed.get(id),
        context = surroundings(id, placed, items, edges),
        baseline = conflictsAt(id, at, context, placed, items);
      if (!baseline) continue;
      const prior = previous?.get(id) || at;
      let best = at,
        least = baseline,
        travel = Infinity;
      function consider(p) {
        const defects = conflictsAt(id, p, context, placed, items);
        if (defects >= baseline || defects > least) return;
        const movement =
          Math.hypot(p.x - at.x, p.y - at.y) + 0.42 * Math.hypot(p.x - prior.x, p.y - prior.y);
        if (defects < least || movement < travel) {
          least = defects;
          travel = movement;
          best = p;
        }
      }
      consider(prior);
      for (const other of context.linked) {
        const pivot = placed.get(other),
          dx = at.x - pivot.x,
          dy = at.y - pivot.y;
        const angles = [
          0, 0.065, -0.065, 0.14, -0.14, 0.24, -0.24, 0.38, -0.38, 0.57, -0.57, 0.82, -0.82,
        ];
        if (!previous?.has(id)) angles.push(Math.PI / 2, -Math.PI / 2, 2.25, -2.25, Math.PI);
        for (const shift of angles) {
          const x = dx * Math.cos(shift) - dy * Math.sin(shift),
            y = dx * Math.sin(shift) + dy * Math.cos(shift);
          const end = { x: pivot.x + x, y: pivot.y + y },
            scales = [1, 0.9, 1.11, 0.76, 1.26, 0.62, 1.48];
          // A leaf can finish just before the first unrelated wire crossing its ray.
          if (context.linked.size === 1) {
            let first = 1;
            for (const l of context.lines)
              if (l.id !== other && l.other !== other) {
                const t = crossingFraction({ a: pivot, b: end }, l);
                if (t !== null) first = Math.min(first, t);
              }
            if (first < 1) {
              const item = items.get(id),
                len = Math.max(1, Math.hypot(x, y));
              const room = (item.w * Math.abs(x) + item.h * Math.abs(y)) / (2 * len) + 12;
              const safe = first - room / len;
              if (safe > 0) scales.push(safe);
            }
          }
          for (const scale of scales) consider({ x: pivot.x + scale * x, y: pivot.y + scale * y });
        }
      }
      if (best !== at) {
        placed.set(id, best);
        changed = true;
      }
    }
    if (!changed) break;
  }
}
function rim(rx, ry, meanW, meanH, samples) {
  const horizontal = rx / (meanW + 16),
    vertical = ry / (meanH + 14),
    share = horizontal / (horizontal + vertical);
  const nx = Math.max(4, Math.round((samples * share) / 2)),
    ny = Math.max(4, Math.round((samples * (1 - share)) / 2));
  const slots = [];
  for (let face = 0; face < 4; face++) {
    const n = face % 2 ? ny : nx;
    for (let j = 0; j < n; j++) {
      const t = (2 * j + 1) / n - 1;
      slots.push(
        [
          { x: t * rx, y: -ry, nx: 0, ny: -1 },
          { x: rx, y: t * ry, nx: 1, ny: 0 },
          { x: -t * rx, y: ry, nx: 0, ny: 1 },
          { x: -rx, y: -t * ry, nx: -1, ny: 0 },
        ][face]
      );
    }
  }
  return slots;
}

// For a large neighbourhood (or one surrounded by pinned cards), assign a
// disjoint angular interval to each card's bounding disc in linear time.
function spacedRing(order, hub, heading, hasParent, positions, items) {
  const center = positions.get(hub),
    arc = hasParent ? Math.PI * 1.72 : 2 * Math.PI;
  let occupied = 0,
    maxCard = 0;
  for (const [id, p] of positions) {
    const { w, h } = items.get(id);
    occupied = Math.max(
      occupied,
      Math.hypot(p.x - center.x, p.y - center.y) + Math.hypot(w, h) / 2
    );
  }
  for (const id of order) {
    const { w, h } = items.get(id);
    maxCard = Math.max(maxCard, Math.hypot(w, h) / 2 + 8);
  }
  const step = arc / order.length,
    r = Math.max(occupied + maxCard + 12, maxCard / Math.sin(Math.min(Math.PI / 2, step / 2)));
  order.forEach((id, i) => {
    const a = heading - arc / 2 + (i + 0.5) * step;
    positions.set(id, { x: center.x + r * Math.cos(a), y: center.y + r * Math.sin(a) });
  });
}
// Existing cards (including pins) stay as obstacles. The inside of the rim
// is reserved for spokes; labels extend out from its four sides. If a whole
// fan cannot fit with clear sight lines, retry it on a larger rim.
export function placeFan(hub, children, positions, items, edges, { parent, hints } = {}) {
  if (!children.length) return;
  const center = positions.get(hub),
    prior = positions.get(parent),
    heading = prior ? angle(prior, center) : 0;
  const neighbours = new Map(children.map(id => [id, []])),
    obstacles = new Map(),
    fixedLines = [];
  for (const [id, p] of positions) obstacles.set(id, bounds(p, items.get(id), 6));
  for (const { from, to } of edges) {
    if (from === to) continue;
    neighbours.get(from)?.push(to);
    neighbours.get(to)?.push(from);
    if (positions.has(from) && positions.has(to))
      fixedLines.push(wire(from, positions.get(from), to, positions.get(to), items));
  }
  const order = [...children].sort((a, b) => {
    const pa = hints?.get(a),
      pb = hints?.get(b);
    if (pa && pb)
      return (
        turn(angle(center, pa) - heading) - turn(angle(center, pb) - heading) || a.localeCompare(b)
      );
    if (pa || pb) return pa ? -1 : 1;
    return items.get(a).name.localeCompare(items.get(b).name, 'zh') || a.localeCompare(b);
  });
  if (!order.some(id => hints?.has(id)) && order.length > 2) {
    // Spread similar names around the perimeter without assigning sectors by type.
    const spread = order
      .map((id, i) => ({ id, turn: (i * 0.61803398875) % 1 }))
      .sort((a, b) => a.turn - b.turn);
    order.splice(0, order.length, ...spread.map(x => x.id));
  }
  if (order.length > 96) {
    spacedRing(order, hub, heading, !!prior, positions, items);
    return;
  }
  const meanW = order.reduce((n, id) => n + items.get(id).w, 0) / order.length;
  const meanH = order.reduce((n, id) => n + items.get(id).h, 0) / order.length;
  const aspect = 1.35,
    lanes = 4 * (aspect / (meanW + 16) + 1 / (meanH + 14));
  const ry = Math.max(78, order.length / lanes),
    rx = Math.max(items.get(hub).w / 2 + 46, aspect * ry);
  const emptyAngle = prior ? Math.min(0.57, Math.PI / (order.length + 1) + 0.23) : 0;
  const samples = Math.max(88, Math.min(1200, order.length * 7));
  function attempt(scale) {
    let crossings = 0;
    const slots = rim(rx * scale, ry * scale, meanW, meanH, samples);
    const placed = new Map(positions),
      cards = new Map(obstacles),
      lines = [...fixedLines];
    const toPoint = (s, item) => ({
      x: center.x + s.x + (s.nx * item.w) / 2,
      y: center.y + s.y + (s.ny * item.h) / 2,
    });
    const middle = { w: meanW, h: meanH };
    // Rank directions by their available label space, skipping the incoming
    // branch and areas already occupied by visible cards.
    const clockwise = slots
      .map(s => {
        const p = toPoint(s, middle),
          a = turn(angle(center, p) - heading);
        return { a, s, p };
      })
      .filter(
        ({ a, p }) =>
          Math.abs(a) < Math.PI - emptyAngle &&
          ![...obstacles].some(([id, b]) => id !== hub && fractionInside(center, p, b) > 0)
      )
      .sort((a, b) => a.a - b.a);
    const options = clockwise.length
      ? clockwise
      : slots.map(s => ({
          s,
          p: toPoint(s, middle),
          a: turn(angle(center, toPoint(s, middle)) - heading),
        }));
    for (let i = 0; i < order.length; i++) {
      const id = order[i],
        item = items.get(id),
        old = hints?.get(id);
      const rank =
        options[
          Math.min(options.length - 1, Math.floor(((i + 0.5) * options.length) / order.length))
        ];
      const aim = old ? angle(center, old) : heading + (order.length === 1 ? 0 : rank.a);
      const links = (neighbours.get(id) || []).filter(k => placed.has(k));
      const candidates = slots
        .map(s => {
          const p = toPoint(s, item),
            a = Math.abs(turn(angle(center, p) - aim));
          return { p, price: a * 130 + Math.hypot(p.x - center.x, p.y - center.y) * 0.04 };
        })
        .sort((a, b) => a.price - b.price);
      let best,
        bestCost = Infinity;
      for (const candidate of candidates) {
        if (candidate.price >= bestCost) break;
        const { p } = candidate,
          box = bounds(p, item, 7);
        if ([...cards.values()].some(b => overlaps(b, box))) continue;
        const wires = links.map(k => wire(id, p, k, placed.get(k), items));
        let blocked = 0,
          conflicts = 0;
        for (const l of lines) if (fractionInside(l.a, l.b, box) > 0) blocked++;
        for (const w of wires) {
          for (const [key, b] of cards)
            if (key !== w.other && fractionInside(w.a, w.b, b) > 0) blocked++;
          for (const l of lines)
            if (w.other !== l.id && w.other !== l.other && crosses(w, l)) conflicts++;
        }
        if (blocked) continue;
        const cost = candidate.price + conflicts * 460;
        if (cost < bestCost) {
          best = { p, box, wires, conflicts };
          bestCost = cost;
        }
      }
      if (!best) return null;
      crossings += best.conflicts;
      placed.set(id, best.p);
      cards.set(id, best.box);
      lines.push(...best.wires);
    }
    // Bring priority objects closer where the shorter spoke leaves every other
    // label and wire clear. Existing objects and pins are never candidates here.
    for (const id of order) {
      const item = items.get(id),
        linked = neighbours.get(id);
      if (!['org', 'role'].includes(item.kind) || linked.length !== 1 || linked[0] !== hub)
        continue;
      const far = placed.get(id);
      for (const t of [0.73, 0.84]) {
        const p = { x: center.x + (far.x - center.x) * t, y: center.y + (far.y - center.y) * t };
        const box = bounds(p, item, 7),
          w = wire(id, p, hub, center, items);
        if (
          [...cards].some(
            ([key, b]) =>
              key !== id && (overlaps(b, box) || (key !== hub && fractionInside(w.a, w.b, b) > 0))
          )
        )
          continue;
        if (lines.some(l => l.id !== id && l.other !== id && fractionInside(l.a, l.b, box) > 0))
          continue;
        placed.set(id, p);
        cards.set(id, box);
        const i = lines.findIndex(l => l.id === id || l.other === id);
        lines[i] = w;
        break;
      }
    }
    return { placed, crossings };
  }
  let best;
  for (let step = 0; step < 7; step++) {
    const result = attempt(0.92 * 1.24 ** step);
    if (!result) continue;
    if (!best || result.crossings < best.crossings) best = result;
    if (!best.crossings || step >= 3) break;
  }
  if (best) {
    for (const id of order) positions.set(id, best.placed.get(id));
  } else spacedRing(order, hub, heading, !!prior, positions, items);
}
