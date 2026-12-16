type Add = (path: string, value: string) => void;

// Preserve the spelling of every JSON number, even beyond JS number precision.
class Numeric {
  source: string;
  constructor(source: string) { this.source = source; }

  // Equivalent numeric row IDs share a path. Keep extreme exponents compact.
  id() {
    if (this.source.length > 1024) throw new Error();
    const [base, exponent = '0'] = this.source.split(/[eE]/);
    const [whole, fraction = ''] = base.replace(/^-/, '').split('.');
    const digits = (whole + fraction).replace(/^0+/, '');
    if (!digits) return '0';
    const point = BigInt(exponent) + BigInt(digits.length - fraction.length);
    const sign = base.startsWith('-') ? '-' : '';
    let end = digits.length;
    while (digits[end - 1] === '0') end--;
    const significant = digits.slice(0, end);
    if (point < -6n || point > 21n) return sign + significant + 'e' + (point - BigInt(end));
    const n = Number(point);
    if (n <= 0) return sign + '0.' + '0'.repeat(-n) + significant;
    if (n >= end) return sign + significant.padEnd(n, '0');
    return sign + significant.slice(0, n) + '.' + significant.slice(n);
  }
}

function keyed(key: string, value: unknown, seen: Set<string>) {
  if (!(value instanceof Numeric) && !(typeof value === 'string' && value.trim())) throw new Error();
  const id = value instanceof Numeric ? value.id() : JSON.stringify(value);
  if (seen.has(id)) throw new Error();
  seen.add(id);
  return '[' + JSON.stringify(key) + '=' + id + ']';
}

function jsonFields(text: string, key: string | undefined, add: Add) {
  // Count members before parsing. JSON.parse silently overwrites duplicate names.
  let quoted = false, depth = 0, members = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted && ch === '\\') i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted) {
      if (ch === ':') members++;
      if ((ch === '[' || ch === '{') && ++depth > 32) throw new Error();
      if (ch === ']' || ch === '}') depth--;
    }
  }
  const root: unknown = JSON.parse(text, (_, value, context?: { source?: string }) => {
    if (typeof value === 'number') {
      if (!context?.source) throw new Error();
      return new Numeric(context.source);
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) members -= Object.keys(value).length;
    return value;
  });
  if (members || (key && !Array.isArray(root))) throw new Error();
  const seen = new Set<string>();
  function visit(path: string, value: unknown) {
    if (value instanceof Numeric) return add(path, value.source);
    if (!value || typeof value !== 'object' || !Object.keys(value).length) return add(path, JSON.stringify(value));
    if (Array.isArray(value)) {
      value.forEach((row, i) => {
        let suffix = '[' + i + ']';
        if (key && value === root) {
          if (!row || typeof row !== 'object' || Array.isArray(row) || row instanceof Numeric || !Object.hasOwn(row, key))
            throw new Error();
          suffix = keyed(key, row[key], seen);
        }
        visit(path + suffix, row);
      });
    } else {
      for (const [name, field] of Object.entries(value)) visit(path + '[' + JSON.stringify(name) + ']', field);
    }
  }
  visit('$', root);
}

function csvFields(source: string, key: string | undefined, add: Add) {
  const text = source.replace(/\r\n?/g, '\n');
  // A quoted field can span multiple physical lines. Anchor at the previous delimiter.
  const cell = /(?:"((?:[^"]|"")*)"|([^",\n]*))(,|\n|$)/y;
  const seen = new Set<string>();
  let header: string[] | undefined, keyColumn = -1, record = 0;
  while (cell.lastIndex < text.length) {
    const row: string[] = [];
    let delimiter;
    do {
      const match = cell.exec(text);
      if (!match) throw new Error();
      if (row.length >= 4096) throw new Error();
      row.push(match[1]?.replace(/""/g, '"') ?? match[2]);
      delimiter = match[3];
    } while (delimiter === ',');
    record++;
    if (!header) {
      header = row;
      keyColumn = key ? header.indexOf(key) : -1;
      if (new Set(header).size !== header.length || (key && keyColumn < 0)) throw new Error();
      header.forEach((name, i) => add('R1C' + (i + 1), JSON.stringify(name)));
    } else {
      if (row.length !== header.length) throw new Error();
      const prefix = 'R' + (key ? keyed(key, row[keyColumn], seen) : record);
      for (let i = 0; i < row.length; i++) add(prefix + '[' + JSON.stringify(header[i]) + ']', JSON.stringify(row[i]));
    }
  }
}

// A display-only projection. Fall back to lines for ambiguous or oversized tables.
export function caseFields(source: string, format: 'csv' | 'json', key?: string): Map<string, string> | undefined {
  if (source.length > 128 * 1024 || (key !== undefined && !key.trim())) return;
  const fields = new Map<string, string>();
  try {
    const parse = format === 'csv' ? csvFields : jsonFields;
    parse(source.replace(/^\uFEFF/, ''), key, (path, value) => {
      if (fields.size >= 4096 || path.length > 1024) throw new Error();
      fields.set(path, value);
    });
    if (fields.size) return fields;
  } catch {
    return undefined;
  }
}
