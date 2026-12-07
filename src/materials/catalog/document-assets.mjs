import { isLarkHost } from '../../shared/storage-utils.mjs';

// Some original blocks refer to a file by block ID; its local name is in the media list.
export function documentBlockWithAsset(block, snapshot) {
  if (block.asset || !block.id || !['image', 'img', 'file', 'attachment'].includes(block.type))
    return block;
  const image = block.type === 'image' || block.type === 'img';
  const files = (image ? snapshot.media : snapshot.attachments) || [];
  const reference = block.token || block.src;
  const file = files.find(
    row => row.id === block.id && row.asset && (!reference || reference === (row.token || row.src))
  );
  return file ? { ...block, asset: file.asset, mime: file.mime } : block;
}

// Links point back to the registered document. Signed download URLs expire.
export function documentFileLink(sourceUrl, row) {
  const anchor = row.containerBlockId || row.sourceBlockId;
  if (!/^[\w-]+$/.test(anchor || '')) return null;
  try {
    const url = new URL(sourceUrl);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      !isLarkHost(url.hostname) ||
      !/^\/(docx|wiki)\/[\w-]+\/?$/.test(url.pathname)
    )
      return null;
    url.search = '';
    url.hash = anchor;
    return url.href;
  } catch {
    return null;
  }
}

export function verifiedVideoReferences(snapshot) {
  const links = new Map();
  const rows = (snapshot.attachments || []).filter(row => row.representation === 'source_link');
  if (!rows.length) return links;
  const root = snapshot.original?.nativeGraph;
  if (
    !root?.complete ||
    root.rootId !== snapshot.source.nativeDocumentId ||
    root.documentId !== root.rootId ||
    root.revision !== snapshot.source.revision
  )
    return links;
  const components = new Map((snapshot.components || []).map(row => [row.id, row]));
  const references = new Map(
    (snapshot.original.syncedNativeReferences || []).map(ref => [ref.containerBlockId, ref])
  );
  for (const row of rows) {
    const component = components.get(row.id);
    if (
      !component ||
      component.type !== 'file' ||
      !row.token ||
      row.token !== component.token ||
      row.sourceBlockId !== component.sourceBlockId ||
      row.containerBlockId !== component.containerBlockId ||
      row.name !== component.name ||
      !Number.isSafeInteger(row.sourceSize) ||
      row.sourceSize <= 80 * 1024 ** 2 ||
      (component.declaredSize != null && row.sourceSize !== component.declaredSize) ||
      row.asset ||
      !row.sourceLink ||
      row.sourceLink !== documentFileLink(snapshot.source.url, component)
    )
      continue;
    const graph = component.containerBlockId
      ? references.get(component.containerBlockId)?.graph
      : root;
    const file =
      graph?.complete &&
      graph.blocks.find(
        block => block.block_id === component.sourceBlockId && block.block_type === 23
      )?.file;
    if (
      file?.token === component.token &&
      file.name === component.name &&
      (/\.(mp4|mov|m4v|webm|mkv|avi|wmv|mpeg|mpg)(\.zip)?$/i.test(file.name || '') ||
        /^video\//.test(component.mime || ''))
    )
      links.set(row.id, row);
  }
  return links;
}
