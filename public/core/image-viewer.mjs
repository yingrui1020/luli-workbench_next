import { icon, trapDialogFocus } from './ui.mjs';

const installed = new WeakMap();
export function imagePreviewSource(image, trigger, base) {
  const value = trigger?.dataset?.previewSrc || image.currentSrc || image.src;
  try {
    const url = new URL(value, base),
      origin = new URL(base).origin;
    if (['http:', 'https:', 'blob:'].includes(url.protocol) && url.origin === origin)
      return url.href;
    if (/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) return value;
  } catch {}
  return '';
}

/** One viewer also serves images added later, including pictures in other dialogs. */
export function installImageViewer(doc = document) {
  if (installed.has(doc)) return installed.get(doc);
  const dialog = doc.createElement('dialog');
  dialog.className = 'image-viewer-dialog';
  dialog.setAttribute('aria-labelledby', 'image-viewer-title');
  dialog.innerHTML = `<div class="image-viewer-panel"><header><h2 id="image-viewer-title">查看图片</h2><button type="button" class="icon-only" data-image-close aria-label="关闭图片预览">${icon('close')}</button></header><div class="image-viewer-body"><p role="status" data-image-status>正在加载图片…</p><img data-preview-image alt="" hidden><button type="button" class="secondary" data-image-retry hidden>重新加载</button></div></div>`;
  doc.body.append(dialog);
  const title = dialog.querySelector('h2'),
    picture = dialog.querySelector('img'),
    status = dialog.querySelector('[data-image-status]'),
    retry = dialog.querySelector('[data-image-retry]'),
    closeButton = dialog.querySelector('[data-image-close]');
  let focusBefore,
    source = '',
    retrying = false;
  function load() {
    retrying = doc.activeElement === retry;
    if (retrying) closeButton.focus();
    status.hidden = false;
    status.textContent = '正在加载图片…';
    picture.hidden = true;
    retry.hidden = true;
    picture.src = source;
  }
  picture.addEventListener('load', () => {
    picture.hidden = false;
    status.hidden = true;
    retry.hidden = true;
  });
  picture.addEventListener('error', () => {
    picture.hidden = true;
    status.hidden = false;
    status.textContent = '图片暂时无法加载，请重试。';
    retry.hidden = false;
    if (retrying && dialog.open) retry.focus();
    retrying = false;
  });
  function close() {
    if (dialog.open) dialog.close();
  }
  dialog.addEventListener('keydown', event => trapDialogFocus(dialog, event));
  dialog.addEventListener('click', event => {
    if (event.target === dialog || event.target.closest('[data-image-close]')) close();
    else if (event.target.closest('[data-image-retry]')) load();
  });
  dialog.addEventListener('close', () => {
    retrying = false;
    picture.removeAttribute('src');
    doc.body.classList.remove('image-preview-open');
    if (focusBefore?.isConnected) focusBefore.focus({ preventScroll: true });
    focusBefore = null;
  });
  function open(image, trigger) {
    if (dialog.open || !image?.complete || !image.naturalWidth || image.hidden) return false;
    source = imagePreviewSource(image, trigger, doc.baseURI);
    if (!source) return false;
    focusBefore = trigger;
    title.textContent = trigger.dataset.previewTitle || image.alt || '查看图片';
    picture.alt = title.textContent;
    load();
    dialog.showModal();
    doc.body.classList.add('image-preview-open');
    dialog.querySelector('[data-image-close]').focus();
    return true;
  }
  doc.addEventListener(
    'click',
    event => {
      const target = event.target;
      if (!target?.closest || target.closest('.image-viewer-dialog')) return;
      const explicit = target.closest('[data-image-preview]'),
        image = explicit?.querySelector('img') || target.closest('img[data-image-viewable]');
      if (image && open(image, explicit || image)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true
  );
  doc.addEventListener(
    'keydown',
    event => {
      if (dialog.open && event.key === 'Escape') {
        event.stopPropagation();
        return;
      }
      if (
        ['Enter', ' '].includes(event.key) &&
        event.target?.matches?.('img[data-image-viewable]') &&
        open(event.target, event.target)
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true
  );
  const bound = new WeakSet();
  function prepare(root) {
    const images = [...(root.matches?.('img') ? [root] : []), ...root.querySelectorAll('img')];
    for (const image of images) {
      if (
        bound.has(image) ||
        image.closest(
          '.image-viewer-dialog,[data-image-preview],a,button,[data-no-preview], [aria-hidden="true"]'
        ) ||
        image.getAttribute('aria-hidden') === 'true' ||
        image.alt === ''
      )
        continue;
      bound.add(image);
      const update = () => {
        if (image.complete && image.naturalWidth && !image.hidden) {
          image.dataset.imageViewable = '';
          image.tabIndex = 0;
          image.setAttribute('role', 'button');
          image.setAttribute('aria-haspopup', 'dialog');
          image.setAttribute('aria-label', '放大查看：' + (image.alt || '图片'));
        } else {
          delete image.dataset.imageViewable;
          image.removeAttribute('tabindex');
          image.removeAttribute('role');
          image.removeAttribute('aria-haspopup');
          image.removeAttribute('aria-label');
        }
      };
      image.addEventListener('load', update);
      image.addEventListener('error', update);
      update();
    }
  }
  prepare(doc);
  const observer = new doc.defaultView.MutationObserver(records => {
    for (const record of records)
      for (const node of record.addedNodes) if (node.nodeType === 1) prepare(node);
  });
  observer.observe(doc.body, { childList: true, subtree: true });
  doc.defaultView.addEventListener('hashchange', close);
  const viewer = { close };
  installed.set(doc, viewer);
  return viewer;
}
