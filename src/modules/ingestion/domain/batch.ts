/**
 * Mantem a sequencia sem lacuna dentro do lote: depois da falha de um item, os seguintes da mesma chave
 * sao recusados. Se a chave do item que falhou nem pode ser lida, qualquer seguinte poderia ser dela.
 */
export class BatchSequence {
  private readonly failedKeys = new Set<string>();
  private allBlocked = false;

  private keyOf(raw: unknown): string | null {
    const event = (raw ?? {}) as { partitionkey?: unknown; subject?: unknown };
    const key = event.partitionkey ?? event.subject;
    return typeof key === 'string' ? key : null;
  }

  isBlocked(raw: unknown): boolean {
    const key = this.keyOf(raw);
    return this.allBlocked || (key !== null && this.failedKeys.has(key));
  }

  recordFailure(raw: unknown): void {
    const key = this.keyOf(raw);
    if (key === null) this.allBlocked = true;
    else this.failedKeys.add(key);
  }
}
