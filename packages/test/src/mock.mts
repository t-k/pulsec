import { mock } from 'node:test';

import type { Mock } from '../index.js';

type Callable = (...args: any[]) => unknown;
const spies = new Map<Mock, Callable>();
const active = new WeakMap<object, Map<PropertyKey, Mock>>();

function wrap(original: Callable = () => undefined, obj?: Record<PropertyKey, unknown>, key?: PropertyKey): Mock {
  // Keep the Node mock context private so decorating the spy never mutates the original method.
  const tracked = mock.fn(original);
  const descriptor = obj && key !== undefined && Object.getOwnPropertyDescriptor(obj, key);
  const fn: Mock = Object.assign(function (this: unknown, ...args: unknown[]): unknown {
    return Reflect.apply(tracked, this, args);
  }, {
    mock: {
      get calls(): unknown[][] { return tracked.mock.calls.map(call => call.arguments); },
    },
    mockImplementation(impl: Callable): Mock {
      tracked.mock.mockImplementation(impl);
      return fn;
    },
    mockReturnValue(value: unknown): Mock {
      return fn.mockImplementation(() => value);
    },
    mockReset(): Mock {
      tracked.mock.resetCalls();
      return fn.mockImplementation(original);
    },
    mockRestore(): void {
      if (obj && key !== undefined && spies.delete(fn)) {
        active.get(obj)?.delete(key);
        if (descriptor) Object.defineProperty(obj, key, descriptor);
        else delete obj[key];
      }
      fn.mockReset();
    },
  });
  if (obj && key !== undefined) {
    obj[key] = fn;
    spies.set(fn, original);
    const properties = active.get(obj) ?? new Map<PropertyKey, Mock>();
    properties.set(key, fn);
    active.set(obj, properties);
  }
  return fn;
}

export const vi = {
  fn(impl?: Callable): Mock { return wrap(impl); },
  spyOn(obj: Record<PropertyKey, unknown>, key: PropertyKey): Mock {
    if (typeof key === 'number') key = String(key);
    const existing = active.get(obj)?.get(key);
    const method = obj[key];
    if (existing && method === existing) return existing;
    if (typeof method !== 'function') throw new TypeError('spyOn requires a method');
    // The method was reassigned since: the old spy is no longer attached, so it must not restore anything.
    if (existing) spies.delete(existing);
    return wrap(spies.get(method as Mock) ?? (method as Callable), obj, key);
  },
  restoreAllMocks(): void {
    for (const spy of [...spies.keys()].reverse()) spy.mockRestore();
  },
};
