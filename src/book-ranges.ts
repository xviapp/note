import { Reader } from '@zip.js/zip.js';

export type BookPreview = [offset: number, data: Blob][];

// Share ZIP header and payload requests. Adjacent blocks of the same read
// become one range rather than one round trip per block.
export class BookRanges extends Reader<number> {
  onChange?: () => void;
  private readonly width: number;
  private readonly blocks = new Map<number, Blob>();

  private readonly pending = new Map<number, Promise<void>>();
  private readonly load: (start: number, end: number) => Promise<Blob>;

  constructor(
    size: number,
    load: (start: number, end: number) => Promise<Blob>,
    saved: BookPreview = [],
  ) {
    super(size);
    this.size = size;
    this.load = load;
    // Avoid a tiny last block: the central directory lives at the end.
    this.width = Math.ceil(size / Math.ceil(size / 262144));
    for (const [offset, blob] of saved) {
      if (offset % this.width === 0 && blob.size === Math.min(this.width, size - offset))
        this.blocks.set(offset, blob);
    }
  }

  private async fetchBlocks(start: number, end: number) {
    const blob = await this.load(start, end);
    if (blob.size === this.size) {
      // A proxy may ignore Range and send the entire file.
      start = 0;
      end = this.size;
    }
    if (blob.size !== end - start) throw new Error('书籍分段下载不完整。');
    for (let i = start; i < end; i += this.width)
      this.blocks.set(i, blob.slice(i - start, i - start + this.width));
    this.onChange?.();
  }

  private missing(offset: number) {
    return !this.blocks.has(offset) && !this.pending.has(offset);
  }

  private async parts(offset: number, length: number, background = false) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0)
      throw new Error('书籍读取范围无效。');
    const start = offset - (offset % this.width);
    const end = Math.min(offset + length, this.size);
    // Fill gaps sequentially in the background. Larger contiguous ranges
    // reduce Worker and R2 calls without increasing foreground concurrency.
    const maxBlocks = background ? 32 : 16;
    const wait = new Set<Promise<void>>();
    for (let i = start; i < end; i += this.width) {
      if (this.missing(i)) {
        let until = i + this.width;
        while (until < end && until - i < this.width * maxBlocks && this.missing(until))
          until += this.width;
        const request = this.fetchBlocks(i, Math.min(until, this.size)).finally(() => {
          for (let j = i; j < until; j += this.width) this.pending.delete(j);
        });
        for (let j = i; j < until; j += this.width) this.pending.set(j, request);
      }
      const pending = this.pending.get(i);
      if (pending && background) await pending;
      else if (pending) wait.add(pending);
    }
    await Promise.all(wait);
    const blobs: Blob[] = [];
    for (let i = start; i < end; i += this.width) blobs.push(this.blocks.get(i)!);
    return blobs;
  }

  warm(offset: number, length: number) {
    void this.parts(offset, length).catch(() => {});
  }

  async readUint8Array(offset: number, length: number) {
    if (!length || offset >= this.size) return new Uint8Array();
    const start = offset % this.width;
    const parts = await this.parts(offset, length);
    const blob = new Blob(parts);
    return new Uint8Array(await blob.slice(start, start + length).arrayBuffer());
  }

  preview(): BookPreview {
    return [...this.blocks];
  }

  async complete(type: string) {
    const parts = await this.parts(0, this.size, true);
    return new Blob(parts, { type });
  }
}
