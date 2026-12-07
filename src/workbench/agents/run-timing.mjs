export function stamp(value, short = false) {
  const v = typeof value === 'string' ? Date.parse(value) : value;
  if (!Number.isFinite(v)) return '未记录';
  const str = new Date(v + 28800000).toISOString();
  return (short ? '' : str.slice(0, 10).replaceAll('-', '/') + ' ') + str.slice(11, 19);
}

export const complete = c => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end >= c.start;
