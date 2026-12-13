// Turn identity context (pass1 A02-H1): sub-calls (vision, history
// summary, planner helpers) that do not receive ownerKey explicitly
// inherit the acting turn's identity, so they draw the caller's own
// keys — never operator env keys for a visitor, never another
// account's pool. Set once per turn in apiOrchestrator after identity
// resolution; AsyncLocalStorage keeps concurrent turns separate.
import { AsyncLocalStorage } from 'node:async_hooks';

export interface TurnIdentity {
  ownerKey?: string;
  googleSub?: string | null;
  isOwnerOrAdmin?: boolean;
}

const storage = new AsyncLocalStorage<TurnIdentity>();

export function enterTurnIdentity(identity: TurnIdentity): void {
  storage.enterWith(identity);
}

export function currentTurnIdentity(): TurnIdentity | undefined {
  return storage.getStore();
}

export function runWithTurnIdentity<T>(identity: TurnIdentity, fn: () => T): T {
  return storage.run(identity, fn);
}
