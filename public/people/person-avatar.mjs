import { escape as e, icon } from '../core/ui.mjs';

/** A picture is presentation only; it never establishes or changes identity. */
export function personAvatar(
  person,
  { selectionId = '', large = false, appearancePath = '', hint = '' } = {}
) {
  const path =
    appearancePath ||
    (selectionId
      ? 'contacts/avatar?' + new URLSearchParams({ selectionId })
      : person?.id && (person.accounts?.length || person.hasAvatar)
        ? 'people/avatar?' + new URLSearchParams({ id: person.id })
        : '');
  const initial = [...String(person?.name || '?')][0];
  const cls = `person-avatar${large ? ' large' : ''}`;
  if (!path)
    return hint
      ? `<span class="${cls}" tabindex="0" role="img" data-tip="${e(hint)}" aria-label="${e(hint)}">${e(initial)}</span>`
      : `<span class="${cls}" aria-hidden="true"><span>${e(initial)}</span></span>`;
  const label = `${person?.name || '人员'}的大头像`;
  return `<button type="button" class="${cls}" ${hint ? `data-portrait-hint data-tip="${e(hint)}"` : 'data-image-preview'} data-preview-src="/materials/api/${e(path)}&amp;size=large" data-preview-title="${e(label)}" aria-label="${e(hint || '查看' + label)}" ${hint ? '' : 'aria-haspopup="dialog" title="查看大头像" disabled'}><span aria-hidden="true">${e(initial)}</span><img data-person-avatar src="/materials/api/${e(path)}" alt="" width="${large ? 36 : 28}" height="${large ? 36 : 28}" loading="lazy" decoding="async" referrerpolicy="no-referrer"></button>`;
}

export function chatAvatar(source) {
  const path = 'chats/avatar?' + new URLSearchParams({ id: source.id }),
    label = `${source.title || '群聊'}的群头像`;
  return `<button type="button" class="person-avatar chat-avatar" data-image-preview data-preview-src="/materials/api/${e(path)}&amp;size=large" data-preview-title="${e(label)}" aria-label="查看${e(label)}" aria-haspopup="dialog" title="查看群头像" disabled><span aria-hidden="true">${icon('chat')}</span><img data-person-avatar src="/materials/api/${e(path)}" alt="" width="28" height="28" loading="lazy" decoding="async" referrerpolicy="no-referrer"></button>`;
}

export function mountPersonAvatars(root) {
  for (const image of root.querySelectorAll('img[data-person-avatar]')) {
    const button = image.closest?.('button[data-image-preview],button[data-portrait-hint]');
    const ready = () => {
      image.hidden = false;
      if (button) {
        button.disabled = false;
        if (button.hasAttribute?.('data-portrait-hint')) {
          button.setAttribute('data-image-preview', '');
          button.setAttribute('aria-haspopup', 'dialog');
        }
      }
    };
    const failed = () => {
      image.hidden = true;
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
