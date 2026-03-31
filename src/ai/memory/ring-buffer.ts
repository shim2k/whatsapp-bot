export class RingBuffer<T> {
  private buffer: T[] = [];
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  /** Push an item. Returns the evicted item if buffer was full, otherwise null. */
  push(item: T): T | null {
    let evicted: T | null = null;
    if (this.buffer.length >= this.capacity) {
      evicted = this.buffer.shift()!;
    }
    this.buffer.push(item);
    return evicted;
  }

  getAll(): T[] {
    return [...this.buffer];
  }

  get size(): number {
    return this.buffer.length;
  }

  clear(): void {
    this.buffer = [];
  }
}
