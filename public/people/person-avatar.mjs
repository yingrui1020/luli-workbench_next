import { escape as e, icon } from '../core/ui.mjs';

const failedAvatars = new Set();

function avatarFallbackSpan(cls, initial, hint) {
  return hint
    ? `<span class="${cls}" tabindex="0" role="img" data-tip="${e(hint)}" aria-label="${e(hint)}">${e(initial)}</span>`
    : `<span class="${cls}" aria-hidden="true"><span>${e(initial)}</span></span>`;
}

/** A picture is presentation only; it never establishes or changes identity. */
export function personAvatar(
  person,
  { selectionId = '', large = false, appearancePath = '', hint = '' } = {}
) {
  const explicitUrl = typeof person?.avatarUrl === 'string' ? person.avatarUrl.trim() : '';
  const path =
    appearancePath ||
    (selectionId
      ? 'contacts/avatar?' + new URLSearchParams({ selectionId })
      : person?.id && person.hasAvatar === true
        ? 'people/avatar?' + new URLSearchParams({ id: person.id })
        : '');
  const src = path ? `/materials/api/${path}` : explicitUrl;
  const previewSrc = path ? `/materials/api/${path}&size=large` : explicitUrl;
  const initial = [...String(person?.name || '?')][0];
  const cls = `person-avatar${large ? ' large' : ''}`;
  if (!src || failedAvatars.has(src)) return avatarFallbackSpan(cls, initial, hint);
  const label = `${person?.name || '人员'}的大头像`;
  return `<button type="button" class="${cls}" ${hint ? `data-portrait-hint data-tip="${e(hint)}"` : 'data-image-preview'} data-preview-src="${e(previewSrc)}" data-preview-title="${e(label)}" aria-label="${e(hint || '查看' + label)}" ${hint ? '' : 'aria-haspopup="dialog" title="查看大头像"'} data-avatar-pending><span aria-hidden="true">${e(initial)}</span><img data-person-avatar src="${e(src)}" alt="" width="${large ? 36 : 28}" height="${large ? 36 : 28}" loading="lazy" decoding="async" referrerpolicy="no-referrer"></button>`;
}

export function chatAvatar(source) {
  if (source?.hasAvatar === false) {
    return `<span class="person-avatar chat-avatar" aria-hidden="true">${icon('chat')}</span>`;
  }
  const path = 'chats/avatar?' + new URLSearchParams({ id: source.id }),
    src = `/materials/api/${path}`,
    label = `${source.title || '群聊'}的群头像`;
  if (failedAvatars.has(src)) {
    return `<span class="person-avatar chat-avatar" aria-hidden="true">${icon('chat')}</span>`;
  }
  return `<button type="button" class="person-avatar chat-avatar" data-image-preview data-preview-src="${e(src)}&amp;size=large" data-preview-title="${e(label)}" aria-label="查看${e(label)}" aria-haspopup="dialog" title="查看群头像" data-avatar-pending><span aria-hidden="true">${icon('chat')}</span><img data-person-avatar src="${e(src)}" alt="" width="28" height="28" loading="lazy" decoding="async" referrerpolicy="no-referrer"></button>`;
}

function replaceWithFallbackSpan(button) {
  const doc = button.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof button.replaceWith !== 'function') return false;
  const span = doc.createElement('span');
  span.className = button.className;
  if (button.hasAttribute('data-portrait-hint')) {
    span.tabIndex = 0;
    span.setAttribute('role', 'img');
    const tip = button.getAttribute('data-tip') || button.getAttribute('aria-label') || '';
    if (tip) {
      span.setAttribute('data-tip', tip);
      span.setAttribute('aria-label', tip);
    }
  } else {
    span.setAttribute('aria-hidden', 'true');
  }
  const fallback = button.querySelector('span');
  if (fallback) span.append(fallback.cloneNode(true));
  else span.textContent = button.textContent || '';
  button.replaceWith(span);
  return true;
}

export function mountPersonAvatars(root) {
  for (const image of root.querySelectorAll('img[data-person-avatar]')) {
    const button = image.closest?.('button[data-image-preview],button[data-portrait-hint]');
    const rawSrc = image.getAttribute?.('src') || image.src || '';
    const ready = () => {
      image.hidden = false;
      if (rawSrc) failedAvatars.delete(rawSrc);
      if (button) {
        button.disabled = false;
        button.removeAttribute?.('data-avatar-pending');
        if (button.hasAttribute?.('data-portrait-hint')) {
          button.setAttribute('data-image-preview', '');
          button.setAttribute('aria-haspopup', 'dialog');
        }
      }
    };
    const failed = () => {
      image.hidden = true;
      if (rawSrc) failedAvatars.add(rawSrc);
      if (button && replaceWithFallbackSpan(button)) return;
      if (button?.hasAttribute?.('data-portrait-hint')) {
        button.removeAttribute('data-image-preview');
        button.removeAttribute('aria-haspopup');
      } else if (button) button.disabled = true;
    };
    image.addEventListener('load', ready);
    image.addEventListener('error', failed);
    if (image.complete) {
      if (image.naturalWidth) ready();
      else failed();
    }
  }
}
