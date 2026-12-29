// The surrounding record (path, encoding, owner, source, grants) always stays
// intact. Only repeated payload bytes are shared, never authority or identity.
const prefix = '\u001ehg-file:'
const inlineBytes = 8192

// Keep untouched references on unrelated writes to the same record.
// Copying a file to a different record always requires its verified bytes.
type Owner = { store: object; id: string }
class FileReference {
  readonly key: string
  readonly get: () => string
  constructor(key: string, read: (key: string) => string) {
    this.key = key
    this.get = () => read(key)
  }
}
const deferred = new WeakMap<object, Owner & { refs: Map<string, FileReference> }>()

function deferredReference(container: object, name: string) {
  const ref = deferred.get(container)?.refs.get(name)
  if (ref && Object.getOwnPropertyDescriptor(container, name)?.get === ref.get) return ref
}

// Identity of the encoded JSON string, not evidence that bytes are still readable.
export function deferredFileHash(container: object, name: string) {
  return deferredReference(container, name)?.key
}

export function encodeFileValues(value: unknown, store: (body: string) => string, owner?: Owner & { keep: (key: string) => void }) {
  const maps = new WeakSet<object>()
  const seen = new Map<string, string>()
  return JSON.stringify(value, function (key, v) {
    if (v && typeof v === 'object') {
      if (owner && v instanceof FileReference) {
        owner.keep(v.key)
        return prefix + v.key
      }
      const source = owner && deferred.get(v)
      if (owner && source && source.store === owner.store && source.id === owner.id) {
        v = Object.fromEntries(Object.keys(v).map(name => [name, deferredReference(v, name) ?? v[name]]))
      }
      if (key === 'inputs' || key === 'outputs' || key === 'artifacts' ||
          (key === 'files' && typeof this.markdown === 'string')) maps.add(v)
    }
    if (typeof v !== 'string') return v
    const file = maps.has(this) || (key === 'content' && typeof this.name === 'string' && this.id)
    if (!file || v.length < inlineBytes) return v.startsWith(prefix) ? prefix + ':' + v : v
    let ref = seen.get(v)
    if (!ref) {
      ref = prefix + store(v)
      seen.set(v, ref)
    }
    return ref
  })
}

export function decodeFileValues<T>(text: string, read: (ref: string) => string, owner?: Owner): T {
  if (!text.includes('hg-file:')) return JSON.parse(text)
  const pending: (() => void)[] = []
  const result = JSON.parse(text, function (name, value) {
    if (typeof value !== 'string' || !value.startsWith(prefix)) return value
    const key = value.slice(prefix.length)
    if (key.startsWith(':')) return key.slice(1)
    if (!owner || !name) return read(key)
    // A reviver defines each property after returning. Install accessors
    // once parsing is complete so the parser cannot overwrite them.
    pending.push(() => {
      const entry = deferred.get(this) ?? { ...owner, refs: new Map<string, FileReference>() }
      const ref = new FileReference(key, read)
      entry.refs.set(name, ref)
      deferred.set(this, entry)
      Object.defineProperty(this, name, {
        configurable: true, enumerable: true,
        get: ref.get,
        set(body) {
          Object.defineProperty(this, name, { value: body, writable: true, configurable: true, enumerable: true })
        },
      })
    })
    return value
  })
  for (const install of pending) install()
  return result
}

// Scope the dictionary to one already authorized frame. Reconnects, lost
// frames and permission changes can never resolve a previous reader's data.
export function fileFrame(value: unknown) {
  const files: string[] = []
  const frame = encodeFileValues(value, body => String(files.push(body) - 1))
  return files.length || frame.includes('hg-file:') ? '{"files":' + JSON.stringify(files) + ',"frame":' + frame + '}' : frame
}

export function readFileFrame(text: string) {
  if (!text.startsWith('{"files":')) return JSON.parse(text)
  let files: string[] | undefined
  const envelope = JSON.parse(text, (key, value) => {
    if (!files && key === 'files' && Array.isArray(value)) files = value
    if (!files || typeof value !== 'string' || !value.startsWith(prefix)) return value
    const ref = value.slice(prefix.length)
    if (ref.startsWith(':')) return ref.slice(1)
    const body = files[Number(ref)]
    if (typeof body !== 'string') throw new Error('推送中的文件引用不完整。')
    return body
  })
  return envelope.frame
}
