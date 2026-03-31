import { RingBuffer } from "./ring-buffer.js";
import type { BufferedMessage } from "../types.js";

export class GroupMemory {
  private buffer: RingBuffer<BufferedMessage>;
  private evictionQueue: BufferedMessage[] = [];
  private readonly consolidationBatchSize: number;

  constructor(windowSize: number, consolidationBatchSize: number) {
    this.buffer = new RingBuffer<BufferedMessage>(windowSize);
    this.consolidationBatchSize = consolidationBatchSize;
  }

  /** Add a message. Returns true if a consolidation batch is ready. */
  addMessage(msg: BufferedMessage): boolean {
    const evicted = this.buffer.push(msg);
    if (evicted) {
      this.evictionQueue.push(evicted);
    }
    return this.evictionQueue.length >= this.consolidationBatchSize;
  }

  getRecentMessages(): BufferedMessage[] {
    return this.buffer.getAll();
  }

  /** Drain the eviction queue and return messages to consolidate. */
  drainEvictionQueue(): BufferedMessage[] {
    const batch = this.evictionQueue.splice(0);
    return batch;
  }

  get pendingEvictions(): number {
    return this.evictionQueue.length;
  }
}
