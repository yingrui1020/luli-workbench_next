export const escape = value =>
  String(value ?? '').replace(
    /[&<>"']/g,
    char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
  );

const RAW = Symbol('luli.rawHtml');

export function raw(markup) {
  if (markup && typeof markup === 'object' && markup[RAW]) return markup;
  return { [RAW]: true, value: String(markup ?? '') };
}

function renderPart(value) {
  if (value === null || value === undefined || value === false) return '';
  if (Array.isArray(value)) return value.map(renderPart).join('');
  if (typeof value === 'object' && value[RAW]) return value.value;
  return escape(value);
}

export function html(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) {
    out += renderPart(values[i]) + strings[i + 1];
  }
  return raw(out);
}

export function toHtml(value) {
  return renderPart(value);
}
