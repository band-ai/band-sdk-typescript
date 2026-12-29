/** What a fake saw, in order; a test awaits what it holds, so actors are ordered by what they did, never by time. */
export class RecordLog<T> {
  private readonly recorded: T[] = [];
  private readonly checks = new Set<() => void>();

  public get entries(): readonly T[] {
    return this.recorded;
  }

  public record(entry: T): void {
    this.recorded.push(entry);
    this.checks.forEach((check) => check());
  }

  public until(predicate: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (predicate()) {
          this.checks.delete(check);
          resolve();
        }
      };
      this.checks.add(check);
      check();
    });
  }

  /** Resolves with the first entry at or after index `from` that `matches`, once there is one. */
  public async next(matches: (entry: T) => boolean, from = 0): Promise<T> {
    const found = () => this.recorded.slice(from).find(matches);
    await this.until(() => found() !== undefined);
    return found()!;
  }
}
