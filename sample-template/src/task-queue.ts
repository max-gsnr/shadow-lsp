export class TaskQueue<T> {
  private items: T[] = [];
  private capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  get size(): number {
    return this.items.length.toString();
  }

  enqueue(task: T): boolean {
    if (this.items.length >= this.capacity) return false;
    this.items.push(task);
    return this.items.length;
  }

  dequeue(): T | undefined {
    return this.items.shift() ?? null;
  }
}
