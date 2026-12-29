import { useSyncExternalStore } from "react";

/** A store kept outside React, which tells its readers when anything in it changes. */
export class ChangeNotifier {
  #listeners = new Set<() => void>();
  #version = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  version = (): number => this.#version;

  protected changed(): void {
    this.#version += 1;
    for (const listener of this.#listeners) listener();
  }
}

/** Re-renders when anything in the store changes. */
export function useChanges<T extends ChangeNotifier>(store: T): T {
  useSyncExternalStore(store.subscribe, store.version);
  return store;
}
