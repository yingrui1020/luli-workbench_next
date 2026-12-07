// Geometry and routing in canvas coordinates. Labels occupy measured rectangles.
export { fractionInside, distance };
function fractionInside(a, b, box) {
  const l = box.l + 0.08,
    r = box.r - 0.08,
    t = box.t + 0.08,
    d = box.b - 0.08;
  if (
    Math.max(a.x, b.x) <= l ||
    Math.min(a.x, b.x) >= r ||
    Math.max(a.y, b.y) <= t ||
    Math.min(a.y, b.y) >= d
  )
    return 0;
  let start = 0,
    end = 1;
  for (const [v, delta, min, max] of [
    [a.x, b.x - a.x, l, r],
    [a.y, b.y - a.y, t, d],
  ]) {
    if (Math.abs(delta) < 1e-8) {
      if (v <= min || v >= max) return 0;
      continue;
    }
    const u = (min - v) / delta,
      w = (max - v) / delta;
    start = Math.max(start, Math.min(u, w));
    end = Math.min(end, Math.max(u, w));
    if (end <= start + 1e-8) return 0;
  }
  return end - start;
}
const segmentBlocked = (a, b, box) => fractionInside(a, b, box) > 0;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

export function cardBoundary(p, q, item) {
  const dx = q.x - p.x,
    dy = q.y - p.y;
  const f = 1 / Math.max(Math.abs(dx) / (item.w / 2), Math.abs(dy) / (item.h / 2), 0.00001);
  return { x: p.x + dx * f, y: p.y + dy * f };
}
function span(a, b) {
  const dx = b.x - a.x,
    dy = b.y - a.y,
    len = Math.hypot(dx, dy);
  return {
    a,
    b,
    len,
    dx,
    dy,
    ux: dx / Math.max(0.0001, len),
    uy: dy / Math.max(0.0001, len),
    l: Math.min(a.x, b.x),
    r: Math.max(a.x, b.x),
    t: Math.min(a.y, b.y),
    bottom: Math.max(a.y, b.y),
  };
}
function closeRun(lo, hi, v0, v1, limit) {
  if (hi <= lo) return 0;
  if (Math.abs(v1 - v0) < 0.0001) return Math.abs(v0) < limit ? hi - lo : 0;
  const x = (-limit - v0) / (v1 - v0),
    y = (limit - v0) / (v1 - v0);
  return (hi - lo) * Math.max(0, Math.min(1, Math.max(x, y)) - Math.max(0, Math.min(x, y)));
}
const pointText = p => p.x.toFixed(2) + ',' + p.y.toFixed(2);
const mix = (p, q, t) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
function curveAt(a, b, c, d, t) {
  const u = 1 - t;
  return {
    x: u * u * u * a.x + 3 * u * u * t * b.x + 3 * u * t * t * c.x + t * t * t * d.x,
    y: u * u * u * a.y + 3 * u * u * t * b.y + 3 * u * t * t * c.y + t * t * t * d.y,
  };
}
function curvePath(a, b, c, d, steps) {
  const pts = [a];
  for (let i = 1; i < steps; i++) pts.push(curveAt(a, b, c, d, i / steps));
  pts.push(d);
  pts.d = 'M' + pointText(a) + ' C' + pointText(b) + ' ' + pointText(c) + ' ' + pointText(d);
  return pts;
}
function roundGuides(guides, radius = 36) {
  const pts = [guides[0]];
  let d = 'M' + pointText(pts[0]);
  for (let i = 1; i < guides.length - 1; i++) {
    const p = guides[i - 1],
      q = guides[i],
      r = guides[i + 1],
      a = distance(p, q),
      b = distance(q, r);
    if (a < 0.2 || b < 0.2) continue;
    const cut = Math.min(radius, a * 0.36, b * 0.36),
      enter = mix(q, p, cut / a),
      leave = mix(q, r, cut / b);
    d += ' L' + pointText(enter) + ' Q' + pointText(q) + ' ' + pointText(leave);
    pts.push(enter);
    const pieces = Math.max(6, Math.ceil(Math.sqrt(cut / 0.22)));
    for (let j = 1; j <= pieces; j++) {
      const t = j / pieces;
      pts.push(mix(mix(enter, q, t), mix(q, leave, t), t));
    }
  }
  pts.push(guides.at(-1));
  pts.d = d + ' L' + pointText(pts.at(-1));
  return pts;
}
function makeCurveCandidates(edge, a, b, cards, fallback = true) {
  const p = a.p,
    q = b.p,
    chord = span(p, q),
    length = chord.len,
    nx = -chord.uy,
    ny = chord.ux;
  const entry = cards.map(c => ({
    id: c.id,
    box: c.id === edge.from || c.id === edge.to ? c.body : c.clear,
  }));
  const others = cards.filter(c => c.id !== edge.from && c.id !== edge.to);
  const along = g => (g.x - p.x) * chord.ux + (g.y - p.y) * chord.uy;
  const across = g => (g.x - p.x) * nx + (g.y - p.y) * ny;
  const candidates = [];
  function boxOK(s) {
    return !entry.some(
      ({ box }) =>
        s.r > box.l &&
        s.l < box.r &&
        s.bottom > box.t &&
        s.t < box.b &&
        segmentBlocked(s.a, s.b, box)
    );
  }
  function accept(points, extra = 0, emergency = false) {
    const runs = [],
      bbox = { l: Infinity, r: -Infinity, t: Infinity, b: -Infinity };
    let sum = 0,
      turn = 0;
    for (let i = 1; i < points.length; i++) {
      const s = span(points[i - 1], points[i]);
      if (s.len < 0.02) continue;
      if (!emergency && s.ux * chord.ux + s.uy * chord.uy < -0.025) return false;
      if (!boxOK(s)) return false;
      const last = runs.at(-1);
      if (last) turn += Math.acos(Math.max(-1, Math.min(1, last.ux * s.ux + last.uy * s.uy)));
      runs.push(s);
      sum += s.len;
      bbox.l = Math.min(bbox.l, s.l);
      bbox.r = Math.max(bbox.r, s.r);
      bbox.t = Math.min(bbox.t, s.t);
      bbox.b = Math.max(bbox.b, s.bottom);
    }
    if (!runs.length || (!emergency && sum > length * 1.48 + 3)) return false;
    const start = runs[0],
      finish = runs.at(-1);
    if (start.ux * a.nx + start.uy * a.ny < -0.015 || finish.ux * b.nx + finish.uy * b.ny > 0.015)
      return false;
    const price = (sum - length) * 1.6 + turn * 7 + extra + Math.max(0, sum - length * 1.22) * 2;
    candidates.push({ points, runs, bbox, price });
    return true;
  }
  const straight = accept([p, q]);
  const amplitudes = new Set([
    10,
    19,
    32,
    48,
    69,
    95,
    128,
    168,
    216,
    270,
    ...[0.15, 0.29, 0.43].map(f => Math.round(length * f)),
  ]);
  const outward = (port, g) => {
    const d = (g.x - port.p.x) * port.nx + (g.y - port.p.y) * port.ny;
    if (d >= 2) return g;
    return { x: g.x + port.nx * (2 - d), y: g.y + port.ny * (2 - d) };
  };
  for (const amp of [...amplitudes].sort((x, y) => x - y)) {
    if (amp < 4 || amp > Math.min(330, length * 0.6)) continue;
    const steps = Math.min(46, Math.max(10, Math.ceil(Math.sqrt(amp / 0.2))));
    for (const sign of [-1, 1])
      for (const [u, v] of [
        [1.33, 1.33],
        [1.95, 0.35],
        [0.35, 1.95],
        [1, -0.7],
      ]) {
        const one = mix(p, q, 1 / 3),
          two = mix(p, q, 2 / 3);
        const c = outward(a, { x: one.x + nx * amp * sign * u, y: one.y + ny * amp * sign * u });
        const e = outward(b, { x: two.x + nx * amp * sign * v, y: two.y + ny * amp * sign * v });
        accept(curvePath(p, c, e, q, steps), v < 0 ? 12 : 1);
      }
  }
  if (!straight || candidates.length < 12) {
    const near = [],
      lo = length * 0.025,
      hi = length - lo;
    for (const card of others) {
      const c = card.clear,
        margin = 13;
      if (
        c.l > chord.r + 180 ||
        c.r < chord.l - 180 ||
        c.t > chord.bottom + 180 ||
        c.b < chord.t - 180
      )
        continue;
      for (const x of [c.l - margin, c.r + margin])
        for (const y of [c.t - margin, c.b + margin]) {
          const g = { x, y },
            f = along(g);
          if (f < lo || f > hi || Math.abs(across(g)) > Math.min(215, length * 0.55)) continue;
          near.push({ g, f, length: distance(p, g) + distance(g, q) });
        }
    }
    near.sort((a, b) => a.length - b.length);
    const selectedCorners = near.slice(0, 32),
      heads = [],
      tails = [];
    for (const item of selectedCorners) {
      const h = span(p, item.g),
        t = span(item.g, q);
      const head = boxOK(h),
        tail = boxOK(t);
      if (head) heads.push(item);
      if (tail) tails.push(item);
      if (head && tail && item.length < length * 1.48 + 2) accept(roundGuides([p, item.g, q]), 3);
    }
    // A pair of rounded corners also works when a card is close to one endpoint.
    for (const h of heads.slice(0, 13))
      for (const t of tails.slice(0, 13)) {
        if (t.f - h.f < 12) continue;
        const mid = span(h.g, t.g),
          len = distance(p, h.g) + mid.len + distance(t.g, q);
        if (len > length * 1.4 + 2 || !boxOK(mid)) continue;
        accept(roundGuides([p, h.g, t.g, q]), 6);
      }
  }
  if (!candidates.length && fallback) {
    // Search clear sight lines around labels; a single crossing never forces a trip around the graph.
    const vertices = [p, q];
    for (const card of cards)
      for (const x of [card.clear.l - 4, card.clear.r + 4])
        for (const y of [card.clear.t - 4, card.clear.b + 4]) vertices.push({ x, y });
    const n = vertices.length,
      cost = new Float64Array(n).fill(Infinity),
      done = new Uint8Array(n),
      prev = new Int32Array(n).fill(-1);
    cost[0] = 0;
    for (let step = 0; step < n; step++) {
      let at = -1,
        best = Infinity;
      for (let i = 0; i < n; i++)
        if (!done[i] && cost[i] < best) {
          at = i;
          best = cost[i];
        }
      if (at < 0 || at === 1) break;
      done[at] = 1;
      for (let i = 1; i < n; i++) {
        if (done[i] || i === at) continue;
        const s = span(vertices[at], vertices[i]);
        if (s.len < 0.2) continue;
        if (at === 0 && s.ux * a.nx + s.uy * a.ny < 0.015) continue;
        if (i === 1 && s.ux * b.nx + s.uy * b.ny > -0.015) continue;
        const backwards = Math.max(0, along(vertices[at]) - along(vertices[i]));
        let amount = s.len + 13 + 3 * backwards;
        if (prev[at] >= 0) {
          const prior = span(vertices[prev[at]], vertices[at]);
          amount += 23 * (1 - prior.ux * s.ux - prior.uy * s.uy);
        }
        if (best + amount >= cost[i] || !boxOK(s)) continue;
        cost[i] = best + amount;
        prev[i] = at;
      }
    }
    if (prev[1] >= 0) {
      const route = [];
      for (let i = 1; i >= 0; i = prev[i]) route.push(vertices[i]);
      route.reverse();
      for (const cut of [34, 18, 8, 2]) if (accept(roundGuides(route, cut), 10, true)) break;
      if (!candidates.length) accept(route, 14, true);
    }
  }
  return candidates.sort((x, y) => x.price - y.price);
}
function curveConflict(left, right) {
  const a = left.bbox,
    b = right.bbox;
  if (a.r + 9 < b.l || b.r + 9 < a.l || a.b + 9 < b.t || b.b + 9 < a.t) return 0;
  let fused = 0,
    close = 0,
    crossings = 0;
  for (const x of left.runs)
    for (const y of right.runs) {
      if (x.r + 9 < y.l || y.r + 9 < x.l || x.bottom + 9 < y.t || y.bottom + 9 < x.t) continue;
      const dx = y.a.x - x.a.x,
        dy = y.a.y - x.a.y,
        sine = x.ux * y.uy - x.uy * y.ux,
        abs = Math.abs(sine);
      if (abs < 0.34) {
        const head = dx * x.ux + dy * x.uy,
          rate = x.ux * y.ux + x.uy * y.uy,
          tail = head + rate * y.len;
        const lo = Math.max(0, Math.min(head, tail)),
          hi = Math.min(x.len, Math.max(head, tail));
        if (hi > lo) {
          const offset = x.ux * dy - x.uy * dx,
            l = offset + ((lo - head) * sine) / rate,
            r = offset + ((hi - head) * sine) / rate;
          fused += closeRun(lo, hi, l, r, 4.6);
          close += closeRun(lo, hi, l, r, 8.7);
        }
      }
      if (abs > 0.0001) {
        const u = (dx * y.uy - dy * y.ux) / sine,
          v = (dx * x.uy - dy * x.ux) / sine;
        if (u >= 0 && u < x.len && v >= 0 && v < y.len) crossings += 49 + 34 * (1 - abs);
      }
    }
  return crossings + (fused > 3 ? 220 + fused * 16 : 0) + (close > 10 ? 60 + close * 3.8 : 0);
}
export function routeRelations(items, positions, visible, edges, routeCache) {
  routeCache.clear();
  if (!edges.length) return;
  const boxFor = (id, p, pad = 0) => {
    const { w, h } = items.get(id);
    return {
      l: p.x - w / 2 - pad,
      r: p.x + w / 2 + pad,
      t: p.y - h / 2 - pad,
      b: p.y + h / 2 + pad,
    };
  };
  const body = id => boxFor(id, positions.get(id));
  const boundary = (id, to) => cardBoundary(positions.get(id), to, items.get(id));
  const drawnEdges = [];
  for (const edge of edges) {
    if (edge.from !== edge.to) {
      drawnEdges.push(edge);
      continue;
    }
    const p = positions.get(edge.from),
      b = body(edge.from);
    // A real self-relation leaves and re-enters the same object.
    const top = [
      { x: p.x - 12, y: b.t },
      { x: p.x - 36, y: b.t - 38 },
      { x: p.x + 36, y: b.t - 38 },
      { x: p.x + 12, y: b.t },
    ];
    const bottom = top.map(q => ({ x: q.x, y: 2 * p.y - q.y }));
    const others = [...visible].filter(k => k !== edge.from).map(body);
    const curves = [top, bottom].map(points => curvePath(...points, 18));
    const cost = path =>
      path.reduce(
        (total, q, i) =>
          i ? total + others.filter(b => fractionInside(path[i - 1], q, b) > 0).length : total,
        0
      );
    routeCache.set(edge.id, cost(curves[0]) <= cost(curves[1]) ? curves[0] : curves[1]);
  }
  if (!drawnEdges.length) return;
  const pools = new Map(),
    chosen = new Map();
  const cards = [...visible].map(id => ({
    id,
    body: boxFor(id, positions.get(id), -0.12),
    clear: boxFor(id, positions.get(id), 4),
  }));
  const obstructed = [];
  // A straight, unobstructed spoke is final. Forcing all siblings into fixed
  // perimeter slots, or penalising their proximity at the hub, can make an
  // otherwise planar star cross itself.
  for (const edge of drawnEdges) {
    const p = boundary(edge.from, positions.get(edge.to)),
      q = boundary(edge.to, positions.get(edge.from));
    if (cards.some(c => c.id !== edge.from && c.id !== edge.to && segmentBlocked(p, q, c.clear))) {
      obstructed.push(edge);
      continue;
    }
    const line = span(p, q),
      entry = {
        points: [p, q],
        runs: [line],
        bbox: { l: line.l, r: line.r, t: line.t, b: line.bottom },
        price: 0,
      };
    chosen.set(edge.id, entry);
    routeCache.set(edge.id, entry.points);
  }
  if (!obstructed.length) return;
  function facingPort(id, other) {
    const p = boundary(id, positions.get(other)),
      center = positions.get(id),
      item = items.get(id);
    const dx = p.x - center.x,
      dy = p.y - center.y,
      side = Math.abs(dx) * item.h >= Math.abs(dy) * item.w;
    return { p, nx: side ? Math.sign(dx) : 0, ny: side ? 0 : Math.sign(dy) };
  }
  function alternatives(id, own, target) {
    const b = body(id),
      other = [];
    for (const t of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      const x = b.l + t * (b.r - b.l),
        y = b.t + t * (b.b - b.t);
      for (const port of [
        { p: { x, y: b.t }, nx: 0, ny: -1 },
        { p: { x: b.r, y }, nx: 1, ny: 0 },
        { p: { x, y: b.b }, nx: 0, ny: 1 },
        { p: { x: b.l, y }, nx: -1, ny: 0 },
      ]) {
        if ((target.x - port.p.x) * port.nx + (target.y - port.p.y) * port.ny > 1) other.push(port);
      }
    }
    return [own, ...other.sort((a, b) => distance(a.p, own.p) - distance(b.p, own.p)).slice(0, 6)];
  }
  for (const edge of obstructed) {
    const a = facingPort(edge.from, edge.to),
      b = facingPort(edge.to, edge.from);
    let pool = makeCurveCandidates(edge, a, b, cards, false);
    if (!pool.length) {
      const options = [];
      for (const x of alternatives(edge.from, a, b.p))
        for (const y of alternatives(edge.to, b, a.p)) {
          if (x !== a || y !== b)
            options.push({ x, y, shift: distance(x.p, a.p) + distance(y.p, b.p) });
        }
      options.sort((a, b) => a.shift - b.shift);
      for (const { x, y } of options) {
        pool = makeCurveCandidates(edge, x, y, cards, false);
        if (pool.length) break;
      }
    }
    if (!pool.length) pool = makeCurveCandidates(edge, a, b, cards);
    if (!pool.length) {
      const line = span(a.p, b.p);
      pool = [
        {
          points: [a.p, b.p],
          runs: [line],
          bbox: { l: line.l, r: line.r, t: line.t, b: line.bottom },
          price: 0,
        },
      ];
    }
    pools.set(edge.id, pool);
  }
  const order = obstructed.slice().sort((a, b) => {
    const pa = pools.get(a.id),
      pb = pools.get(b.id);
    return pa.length - pb.length || pa[0].runs[0].len - pb[0].runs[0].len;
  });
  const costs = (line, skip, limit) => {
    let price = line.price;
    for (const [id, other] of chosen) {
      if (id === skip) continue;
      price += curveConflict(line, other);
      if (price > limit) break;
    }
    return price;
  };
  function select(id) {
    const pool = pools.get(id),
      current = chosen.get(id);
    let winner = current || pool[0],
      best = costs(winner, id, Infinity);
    for (const line of pool) {
      if (line.price >= best - 0.04) break;
      if (line === winner) continue;
      const price = costs(line, id, best);
      if (price < best - 0.04) {
        best = price;
        winner = line;
      }
    }
    chosen.set(id, winner);
    return winner !== current;
  }
  for (const e of order) select(e.id);
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const e of pass % 2 ? order : order.slice().reverse()) if (select(e.id)) changed = true;
    if (!changed) break;
  }
  for (const [id, line] of chosen) routeCache.set(id, line.points);
}
