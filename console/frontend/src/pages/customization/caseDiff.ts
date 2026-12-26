import type { Answer, FileTask } from '../../../../../customization/contract';
import { caseFields } from './caseFields.ts';

// Older runs sometimes include extra files or omit the encoding of an output.
// Keep their counts, but expose only the files requested by this particular case.
export function caseAnswer(answer?: Answer, task?: FileTask): Answer | undefined {
  if (!answer || !task || !answer.artifacts) return answer;
  const { artifacts, extraArtifactCount = 0 } = answer;
  const names = Object.keys(artifacts);
  const allowed = new Set(task.deliverables ?? Object.keys(task.outputs));
  const requested = names.filter(name => allowed.has(name));
  return {
    ...answer,
    artifacts: Object.fromEntries(requested.map(name => [name, artifacts[name]])),
    artifactEncodings: { ...task.encodings, ...answer.artifactEncodings },
    extraArtifactCount: extraArtifactCount + names.length - requested.length,
  };
}

// Never infer a preview from a filename alone. Keep opaque bytes, SVG, HTML
// and remote references out of image sources, including in legacy reports.
export function previewImage(path: string, value: string) {
  if (value.length > 4 * 1024 * 1024 || value.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(value)) return;
  const prefix = atob(value.slice(0, 16));
  const type = /\.png$/i.test(path) && prefix.startsWith('\x89PNG\r\n\x1a\n') ? 'png'
    : /\.jpe?g$/i.test(path) && prefix.startsWith('\xff\xd8\xff') ? 'jpeg'
    : /\.gif$/i.test(path) && /^GIF8[79]a/.test(prefix) ? 'gif'
    : /\.webp$/i.test(path) && prefix.startsWith('RIFF') && prefix.slice(8) === 'WEBP' ? 'webp'
    : undefined;
  return type && 'data:image/' + type + ';base64,' + value;
}

type Cell = { value: string; line?: number; truncated?: boolean };
export type DiffRow = { field?: string; cells: (Cell | undefined)[] };

const maxChars = 128 * 1024;
const maxLines = 1000;

// Anchor the other columns on the expected output (or the first answer).
// Keep inserted lines between anchors so one insertion does not turn every
// later line into a change. Both axes of the LCS matrix are bounded above.
function align(base: Cell[], lines: Cell[]) {
  const width = lines.length + 1;
  const scores = new Uint16Array((base.length + 1) * width);
  for (let i = base.length - 1; i >= 0; i--) {
    for (let j = lines.length - 1; j >= 0; j--) {
      const p = i * width + j;
      scores[p] = base[i].value === lines[j].value
        ? scores[p + width + 1] + 1 : Math.max(scores[p + width], scores[p + 1]);
    }
  }
  const aligned = new Array<Cell | undefined>(base.length);
  const inserted = new Map<number, Cell[]>();
  let start = 0, other = 0;
  function replace(i: number, j: number) {
    while (start < i && other < j) aligned[start++] = lines[other++];
    if (other < j) inserted.set(i, lines.slice(other, j));
    start = i + 1;
    other = j + 1;
  }
  let i = 0, j = 0;
  while (i < base.length && j < lines.length) {
    const p = i * width + j;
    if (base[i].value === lines[j].value) {
      replace(i, j);
      aligned[i++] = lines[j++];
    } else if (scores[p + width] >= scores[p + 1]) i++;
    else j++;
  }
  replace(base.length, lines.length);
  return { aligned, inserted };
}

function lineRows(values: (string | undefined)[]) {
  let clipped = false;
  const columns = values.map(value => {
    const cells: Cell[] = [];
    if (value !== undefined) {
      for (const match of value.slice(0, maxChars).matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
        // An empty answer has a visible EOF. A missing file has no line.
        if (!match[0] && cells.length) break;
        if (cells.length === maxLines) { clipped = true; break; }
        const cell: Cell = { value: match[0], line: cells.length + 1 };
        if (value.length > maxChars && match.index + match[0].length === maxChars)
          cell.truncated = !match[0].endsWith('\n') && (!match[0].endsWith('\r') || value[maxChars] === '\n');
        cells.push(cell);
      }
      if (value.length > maxChars) clipped = true;
    }
    return cells;
  });
  const base = columns[0];
  const others = columns.slice(1).map(lines => align(base, lines));
  const rows: DiffRow[] = [];
  for (let i = 0; i <= base.length; i++) {
    const extra = others.map(column => column.inserted.get(i) ?? []);
    const count = Math.max(0, ...extra.map(items => items.length));
    for (let j = 0; j < count; j++) rows.push({ cells: [undefined, ...extra.map(items => items[j])] });
    if (i < base.length) rows.push({ cells: [base[i], ...others.map(column => column.aligned[i])] });
  }
  return { rows, clipped, fields: false };
}

// These are differences in recorded values only. The service evaluates
// tolerances, output completeness and the task's actual acceptance criteria.
export function diffRows(values: (string | undefined)[], format?: 'csv' | 'json', key?: string) {
  if (format && values.every(value => value === undefined || value.length <= maxChars)) {
    const columns = values.map(value => value === undefined ? new Map<string, string>() : caseFields(value, format, key));
    if (columns.every((column): column is Map<string, string> => !!column)) {
      const fields = new Set(columns.flatMap(column => [...column.keys()]));
      const rows: DiffRow[] = Array.from(fields, field => ({
        field,
        cells: columns.map(column => column.has(field) ? { value: column.get(field)! } : undefined),
      }));
      return { rows, clipped: false, fields: true };
    }
  }
  return lineRows(values);
}
