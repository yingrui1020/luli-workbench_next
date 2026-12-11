import { escape as e } from '../core/ui.mjs';

// A portrait is decorative. The containing name or control remains available immediately.
export function portrait(person, name, large = false) {
  const initial = [...String(name || person?.name || '?')][0];
  return (
    '<span class="person-avatar graph-portrait' +
    (large ? ' large' : '') +
    '" aria-hidden="true"' +
    (person?.id && person.hasAvatar === true ? ' data-portrait-id="' + e(person.id) + '"' : '') +
    '>' +
    e(initial) +
    '</span>'
  );
}

const failures = new Map();
export function mountPortraits(root) {
  const seen = new WeakSet(),
    watched = new Set();
  const load = element => {
    if (!root.contains(element)) return;
    const id = element.dataset.portraitId;
    if ((failures.get(id) || 0) > Date.now()) return;
    const img = new Image(24, 24);
    img.alt = '';
    img.decoding = 'async';
    img.fetchPriority = 'low';
    img.referrerPolicy = 'no-referrer';
    img.hidden = true;
    img.addEventListener(
      'load',
      () => {
        img.hidden = false;
        failures.delete(id);
      },
      { once: true }
    );
    img.addEventListener(
      'error',
      () => {
        img.remove();
        failures.set(id, Date.now() + 60000);
      },
      { once: true }
    );
    img.src = '/materials/api/people/avatar?' + new URLSearchParams({ id });
    element.append(img);
  };
  const observer =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(entries => {
          for (const { target, isIntersecting } of entries)
            if (isIntersecting) {
              observer.unobserve(target);
              watched.delete(target);
              load(target);
            }
        })
      : null;
  return {
    refresh() {
      for (const element of watched)
        if (!root.contains(element)) {
          observer.unobserve(element);
          watched.delete(element);
        }
      for (const element of root.querySelectorAll('[data-portrait-id]')) {
        if (seen.has(element)) continue;
        seen.add(element);
        if (observer) {
          watched.add(element);
          observer.observe(element);
        } else load(element);
      }
    },
    destroy() {
      observer?.disconnect();
      watched.clear();
    },
  };
}
