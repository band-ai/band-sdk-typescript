import { onTestFinished } from "vitest";

import { createDeferred, type Deferred } from "../../../src/core/deferred";

/** A call a fake keeps in flight: `sending` settles with its arguments once it arrives; `release()` lets it finish, failing with the hold's error if it has one. */
export interface HeldCall<A extends unknown[]> {
  readonly sending: Promise<A>;
  release(): void;
}

interface Hold<A extends unknown[]> {
  matches: (...args: A) => boolean;
  error?: Error;
  sending: Deferred<A>;
  released: Deferred;
}

/** One-shot holds on a fake's calls; each hold parks the first call it matches. */
export class CallHolds<A extends unknown[]> {
  private readonly holds: Hold<A>[] = [];

  public hold(matches: (...args: A) => boolean, options: { error?: Error } = {}): HeldCall<A> {
    const hold: Hold<A> = { matches, error: options.error, sending: createDeferred<A>(), released: createDeferred() };
    this.holds.push(hold);
    const release = () => hold.released.resolve();
    // A failed assertion must not leave the held call parked, or teardown hangs
    // waiting for a release that never comes.
    onTestFinished(release);
    return { sending: hold.sending.promise, release };
  }

  /** Whether a hold waits for this call; a fake whose timing others rely on awaits `pass` only then. */
  public isHolding(...args: A): boolean {
    return this.holds.some((candidate) => candidate.matches(...args));
  }

  public async pass(...args: A): Promise<void> {
    const hold = this.holds.find((candidate) => candidate.matches(...args));
    if (!hold) {
      return;
    }
    this.holds.splice(this.holds.indexOf(hold), 1);
    hold.sending.resolve(args);
    await hold.released.promise;
    if (hold.error) {
      throw hold.error;
    }
  }
}
