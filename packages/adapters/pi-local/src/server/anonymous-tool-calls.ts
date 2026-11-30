export class AnonymousToolCallKeys {
  private counter = 0;
  private readonly queues = new Map<string, string[]>();

  start(toolName: string): string {
    const key = `anonymous:${++this.counter}:${toolName}`;
    const queue = this.queues.get(toolName) ?? [];
    queue.push(key);
    this.queues.set(toolName, queue);
    return key;
  }

  end(toolName: string): string | null {
    const queue = this.queues.get(toolName);
    if (!queue || queue.length === 0) return null;
    const key = queue.shift() ?? null;
    if (queue.length === 0) this.queues.delete(toolName);
    return key;
  }

  clear(): void {
    this.queues.clear();
  }
}
