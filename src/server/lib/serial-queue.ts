/**
 * FIFO async task queue that serializes overlapping operations and never wedges
 * when an individual task rejects or throws synchronously.
 */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve()

  /** Enqueues an async operation to execute strictly after all previously enqueued tasks settle. */
  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task)
    this.tail = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
}

interface KeyedQueueEntry {
  queue: SerialQueue
  pending: number
}

/**
 * Per-key async lock built on `SerialQueue`: serializes operations sharing a key while
 * allowing distinct keys to run concurrently, and prunes idle keys once drained.
 */
export class KeyedLock {
  private readonly entries = new Map<string, KeyedQueueEntry>()

  /** Enqueues an async task under `key`, pruning the key entry automatically once idle. */
  enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    let entry = this.entries.get(key)
    if (!entry) {
      entry = { queue: new SerialQueue(), pending: 0 }
      this.entries.set(key, entry)
    }

    entry.pending += 1
    const currentEntry = entry
    const run = currentEntry.queue.enqueue(task)
    return run.finally(() => {
      currentEntry.pending -= 1
      if (currentEntry.pending === 0 && this.entries.get(key) === currentEntry) {
        this.entries.delete(key)
      }
    })
  }

  /** Number of keys currently holding an active or queued task. */
  get activeKeyCount(): number {
    return this.entries.size
  }

  /** Returns true when `key` currently has an active or queued task. */
  hasKey(key: string): boolean {
    return this.entries.has(key)
  }
}
