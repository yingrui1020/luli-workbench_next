/** Limit retained entries by count and by their serialized size. */
export class BoundedCache extends Map {
  #sizes = new Map();
  #bytes = 0;

  constructor({ maxBytes, maxEntryBytes, maxEntries }) {
    super();
    this.maxBytes = maxBytes;
    this.maxEntryBytes = maxEntryBytes;
    this.maxEntries = maxEntries;
  }

  get(key) {
    const value = super.get(key);
    if (value !== undefined) {
      super.delete(key);
      super.set(key, value);
    }
    return value;
  }

  set(key, value, bytes = Buffer.byteLength(JSON.stringify(value))) {
    this.delete(key);
    if (bytes > this.maxEntryBytes || bytes > this.maxBytes) return this;
    while (this.size && (this.size >= this.maxEntries || this.#bytes + bytes > this.maxBytes))
      this.delete(this.keys().next().value);
    super.set(key, value);
    this.#sizes.set(key, bytes);
    this.#bytes += bytes;
    return this;
  }

  delete(key) {
    if (!super.delete(key)) return false;
    this.#bytes -= this.#sizes.get(key);
    this.#sizes.delete(key);
    return true;
  }

  clear() {
    super.clear();
    this.#sizes.clear();
    this.#bytes = 0;
  }
}
