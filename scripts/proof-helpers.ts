// Shared type-narrowing helpers for the proof scripts in scripts/*.mts.
// JSON.parse / Response.json() / CDP payloads all arrive as `unknown`;
// these helpers narrow them with real runtime checks instead of `as` casts.
import express from 'express';
import type { Response } from 'express';

/** True when `value` is a non-null, non-array object (narrowing to a string-keyed record). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Narrow `value` to a record, throwing when it is not an object. */
export function asRecord(value: unknown, label = 'value'): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`expected an object for ${label}`);
  return value;
}

/** Narrow `value` to an array of records (empty array when it is not an array). */
export function asRecordArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord);
}

/** Narrow `value` to an array of strings (non-strings dropped). */
export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

/** Narrow `value` to a string (fallback when it is not one). */
export function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** Narrow `value` to a number (fallback when it is not one). */
export function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' ? value : fallback;
}

/** Narrow `value` to a boolean (only literal `true` counts). */
export function asBoolean(value: unknown): boolean {
  return value === true;
}

/** Parse JSON text and narrow the result to a record. */
export function parseJsonObject(text: string, label = 'JSON'): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  return asRecord(parsed, label);
}

/** The URL a fetch stub was called with (string passthrough, .href/.url otherwise). */
export function fetchInputUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/**
 * SSE sink for proofs that drive handleOrchestratedChat: a test double for
 * Express's Response, built on the real response prototype
 * (`express.response`). The handler only calls setHeader/write/end/on/once;
 * write() collects the SSE `data:` lines as parsed records. onEnd runs
 * when the handler ends the stream (the proof's runTurn resolves there).
 */
export interface SseSink {
  res: Response;
  events: Array<Record<string, unknown>>;
}

export function makeSseSink(onEnd: () => void, onEvent?: (event: Record<string, unknown>) => void): SseSink {
  const events: Array<Record<string, unknown>> = [];
  // Production attachTurnSubscriber (server/agent/turnState.ts) registers
  // res.on('close') / res.on('finish') to run subscriber cleanup (clear
  // the 15 s heartbeat interval, drop the subscriber). The old no-op
  // stubs discarded both registrations, so cleanup never ran and the
  // heartbeat kept writing into a dead sink. Keep a real listener
  // registry and fire both events when the stream ends (finish first,
  // then close — Node's order for a completed response).
  type SinkListener = (...args: Array<unknown>) => void;
  const listeners = new Map<string, Array<SinkListener>>();
  const fire = (event: string): void => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn();
  };
  const res = Object.assign(Object.create(express.response) as Response, {
    setHeader(): void {},
    on(event: string, listener: SinkListener): Response {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return res;
    },
    once(event: string, listener: SinkListener): Response {
      const wrapped: SinkListener = (...args) => {
        listeners.set(event, (listeners.get(event) ?? []).filter((fn) => fn !== wrapped));
        listener(...args);
      };
      return res.on(event, wrapped);
    },
    write(chunk: string): boolean {
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        try {
          const event = parseJsonObject(line.slice(6));
          events.push(event);
          onEvent?.(event);
        } catch {
          // Heartbeat / non-JSON line: ignore.
        }
      }
      return true;
    },
    end(): void {
      fire('finish');
      fire('close');
      onEnd();
    },
  });
  return { res, events };
}
