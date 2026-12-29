interface Timed {
  startedAt: number;
  endedAt?: number;
}

/**
 * The daemon's times moved onto this clock, so a run time counted here does
 * not start minutes off on a device whose clock is. `daemonNow` is absent
 * from an older daemon, whose times are taken as they are.
 */
export function onLocalClock<T extends Timed>(items: readonly T[], daemonNow: number | undefined): T[] {
  const skew = daemonNow === undefined ? 0 : Date.now() - daemonNow;
  return items.map((item) => ({
    ...item,
    startedAt: item.startedAt + skew,
    endedAt: item.endedAt === undefined ? undefined : item.endedAt + skew,
  }));
}
