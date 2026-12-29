import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import type { StartRequest } from '../../../../../customization/contract';

export type Submission = { id: string; digest: string; parentId?: string };
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const key = 'hg.customization.submissions.v1';
const messageKey = 'hg.customization.messages.v1';
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

// sessionStorage is tab-local and survives reload. When storage is disabled,
// keep the same small receipt in the current history entry instead.
export function submissionStore(): Store {
  try {
    const storage = window.sessionStorage;
    storage.getItem(key);
    return storage;
  } catch {
    return {
      getItem: name => history.state?.[name] ?? null,
      setItem: (name, value) => history.replaceState({ ...history.state, [name]: value }, ''),
      removeItem: name => {
        const state = { ...history.state };
        delete state[name];
        history.replaceState(state, '');
      },
    };
  }
}

export function receipts(store = submissionStore(), namespace = key): Submission[] {
  try {
    const rows = JSON.parse(store.getItem(namespace) ?? '[]');
    return Array.isArray(rows) ? rows.filter(row => row && uuid.test(row.id) && /^[a-f\d]{64}$/.test(row.digest)
      && (row.parentId === undefined || typeof row.parentId === 'string')) : [];
  } catch {
    return [];
  }
}

// LAN deployments over HTTP expose getRandomValues but may have neither
// randomUUID nor SubtleCrypto. Construct a UUIDv4 from the same random source.
export function operationId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function fingerprint(input: unknown) {
  // Match the server's canonicalization. File order is immaterial, but even a
  // whitespace change to an expected result must produce a different key.
  const payload = JSON.stringify(input, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return bytesToHex(sha256(utf8ToBytes(payload)));
}

export function beginSubmission(input: StartRequest, store = submissionStore()): Submission {
  return remember(input, store, key);
}

export function beginMessage(
  parentId: string,
  text: string,
  options?: { allowOutboundSearch?: boolean; allowPackageLookup?: boolean; resolvesClarification?: boolean; questionId?: string },
  store = submissionStore(),
): Submission {
  return remember({
    parentId,
    text,
    ...(options?.allowOutboundSearch && { allowOutboundSearch: true }),
    ...(options?.allowPackageLookup && { allowPackageLookup: true }),
    ...(options?.resolvesClarification !== undefined && { resolvesClarification: options.resolvesClarification }),
    ...(options?.questionId && { questionId: options.questionId }),
  }, store, messageKey);
}

function remember<T extends { parentId?: string }>(input: T, store: Store, namespace: string): Submission {
  const digest = fingerprint(input);
  const prior = receipts(store, namespace);
  const entry = prior.find(row => row.digest === digest)
    ?? { id: operationId(), digest, parentId: input.parentId };
  // Save before the POST. Keep other unconfirmed requests if this draft changed.
  store.setItem(namespace, JSON.stringify([entry, ...prior.filter(row => row.id !== entry.id)]));
  return entry;
}

export function completeSubmission(id: string, store = submissionStore()) {
  forget(id, store, key);
}

export function completeMessage(id: string, store = submissionStore()) {
  forget(id, store, messageKey);
}

function forget(id: string, store: Store, namespace: string) {
  const rest = receipts(store, namespace).filter(row => row.id !== id);
  if (rest.length) store.setItem(namespace, JSON.stringify(rest));
  else store.removeItem(namespace);
}
