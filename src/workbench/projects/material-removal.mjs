// Earlier projects may keep one ref on the event. Delivered files also appear in
// its context. Visit both placements so a second link cannot bypass removal.
export function projectEventRefs(event) {
  const refs = event.refs || (event.ref ? [event.ref] : []);
  return [...refs, ...(event.context?.outputs || [])];
}

const position = ref => JSON.stringify([ref.source, ref.version, ref.block || '']);

export function previewProjectRemoval(projects, sources) {
  if (!projects) return [];
  const ids = new Set(sources.flatMap(source => [source.id, ...(source.aliases || [])]));
  const affected = [];
  for (const row of projects.db.prepare('SELECT body FROM goal_projects ORDER BY id').iterate()) {
    const project = JSON.parse(row.body);
    const following = project.sources.filter(id => ids.has(id));
    const references = [];
    for (const event of project.history) {
      const unique = new Map();
      for (const ref of projectEventRefs(event))
        if (ids.has(ref.source) && !ref.removedBy) unique.set(position(ref), ref);
      for (const ref of unique.values())
        references.push({
          eventId: event.id,
          title: event.progressTitle || event.title,
          sourceId: ref.source,
          snapshotId: ref.version,
          blockId: ref.block || null,
        });
    }
    const tasks = projects.db
      .prepare(
        "SELECT id,source_id,status FROM goal_runs WHERE project_id=? AND status IN ('queued','running') ORDER BY id"
      )
      .all(project.id)
      .filter(run => ids.has(run.source_id))
      .map(run => ({ id: run.id, sourceId: run.source_id, status: run.status }));
    if (following.length || references.length || tasks.length)
      affected.push({ id: project.id, name: project.name, following, references, tasks });
  }
  return affected;
}

// Both functions run inside the workbench's deletion publication transaction.
// The journal records only the affected fields. Unrelated manual edits survive undo.
export function applyProjectRemoval(projects, affected, operationId) {
  for (const item of affected) {
    const p = projects.get(item.id);
    if (item.following.length) {
      p.removedSubscriptions ??= {};
      for (const id of item.following) {
        p.removedSubscriptions[id] = operationId;
        if (p.subscribedAfter) delete p.subscribedAfter[id];
      }
      p.sources = p.sources.filter(id => !item.following.includes(id));
    }
    for (const event of p.history) {
      const targets = new Set(
        item.references
          .filter(ref => ref.eventId === event.id)
          .map(ref =>
            position({ source: ref.sourceId, version: ref.snapshotId, block: ref.blockId })
          )
      );
      for (const ref of projectEventRefs(event))
        if (targets.has(position(ref))) ref.removedBy = operationId;
    }
    for (const run of item.tasks)
      projects.db
        .prepare(
          "UPDATE goal_runs SET status='cancelled', body=json_set(body,'$.removedBy',?,'$.dispatchEpoch',COALESCE(json_extract(body,'$.dispatchEpoch'),0)+1,'$.summary','资料已移除，停止跟进') WHERE id=? AND status IN ('running','queued')"
        )
        .run(operationId, run.id);
    if (item.following.length || item.references.length) projects.save(p);
  }
}

export function restoreProjectRemoval(projects, affected, operationId) {
  for (const item of affected) {
    const p = projects.get(item.id);
    let changed = false;
    for (const id of item.following) {
      if (p.removedSubscriptions?.[id] !== operationId) continue;
      delete p.removedSubscriptions[id];
      if (!p.sources.includes(id)) p.sources.push(id);
      p.subscribedAfter ??= {};
      p.subscribedAfter[id] = projects.mirror.state.manifest?.cursor || 0;
      changed = true;
    }
    if (p.removedSubscriptions && !Object.keys(p.removedSubscriptions).length)
      delete p.removedSubscriptions;
    for (const event of p.history)
      for (const ref of projectEventRefs(event))
        if (ref.removedBy === operationId) {
          delete ref.removedBy;
          changed = true;
        }
    if (changed) projects.save(p);
    for (const run of item.tasks)
      if (projects.follows(p, run.sourceId))
        projects.db
          .prepare(
            "UPDATE goal_runs SET status='queued',body=json_set(json_remove(body,'$.removedBy'),'$.summary','资料已恢复，等待跟进') WHERE id=? AND status='cancelled' AND json_extract(body,'$.removedBy')=?"
          )
          .run(run.id, operationId);
  }
}
