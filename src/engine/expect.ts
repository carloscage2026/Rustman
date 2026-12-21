/**
 * Lightweight, zero-dependency Chai BDD assertion engine + Postman
 * `pm.response.to.*` helpers for Rustman scripts.
 */

import type { HttpResponseData } from "../types/models";

export class AssertionError extends Error {
  public readonly actual: unknown;
  public readonly expected: unknown;

  constructor(message: string, actual?: unknown, expected?: unknown) {
    super(message);
    this.name = "AssertionError";
    this.actual = actual;
    this.expected = expected;
  }
}

function formatVal(value: unknown): string {
  if (typeof value === "string") {
    return value.length > 120 ? JSON.stringify(`${value.slice(0, 117)}...`) : JSON.stringify(value);
  }
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
  if (value instanceof RegExp) return value.toString();
  if (typeof value === "symbol") return value.toString();
  try {
    const seen = new WeakSet<object>();
    const s = JSON.stringify(value, (_k, v: unknown) => {
      if (typeof v === "object" && v !== null) {
        if (seen.has(v)) return "[Circular]";
        seen.add(v);
      }
      return v;
    });
    if (s && s.length > 160) return `${s.slice(0, 157)}...`;
    return s ?? String(value);
  } catch {
    return String(value);
  }
}

function typeOfValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (value instanceof Date) return "date";
  if (value instanceof RegExp) return "regexp";
  if (value instanceof Map) return "map";
  if (value instanceof Set) return "set";
  if (value instanceof Error) return "error";
  if (value instanceof Uint8Array) return "uint8array";
  return typeof value;
}

function deepEqual(a: unknown, b: unknown, seen = new WeakMap<object, object>()): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (seen.get(a) === b) return true;
  seen.set(a, b);

  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof RegExp && b instanceof RegExp) return a.source === b.source && a.flags === b.flags;
  if (Array.isArray(a) !== Array.isArray(b)) return false;

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i], seen)) return false;
    }
    return true;
  }

  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a.entries()) {
      if (!b.has(k) || !deepEqual(v, b.get(k), seen)) return false;
    }
    return true;
  }

  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false;
    for (const v of a.values()) {
      if (!b.has(v)) return false;
    }
    return true;
  }

  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (
      !deepEqual(
        (a as Record<string, unknown>)[k],
        (b as Record<string, unknown>)[k],
        seen,
      )
    ) {
      return false;
    }
  }
  return true;
}

function getNestedProperty(
  target: unknown,
  path: string,
): { found: boolean; value: unknown } {
  if (target === null || target === undefined) return { found: false, value: undefined };
  const normalized = path.replace(/\[(\d+)\]/g, ".$1").replace(/^\./, "");
  const segments = normalized.split(".");
  let current: unknown = target;
  for (const seg of segments) {
    if (current === null || current === undefined) {
      return { found: false, value: undefined };
    }
    if (typeof current === "object" || typeof current === "function") {
      if (seg in (current as object)) {
        current = (current as Record<string, unknown>)[seg];
      } else {
        return { found: false, value: undefined };
      }
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: current };
}

function isSubsetMatch(actual: unknown, expected: unknown, useDeep: boolean): boolean {
  if (expected === null || typeof expected !== "object" || Array.isArray(expected)) {
    return useDeep ? deepEqual(actual, expected) : Object.is(actual, expected);
  }
  if (actual === null || typeof actual !== "object") return false;
  for (const [k, v] of Object.entries(expected as Record<string, unknown>)) {
    if (!Object.prototype.hasOwnProperty.call(actual, k)) return false;
    const actualVal = (actual as Record<string, unknown>)[k];
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      if (!isSubsetMatch(actualVal, v, useDeep)) return false;
    } else if (useDeep ? !deepEqual(actualVal, v) : actualVal !== v) {
      return false;
    }
  }
  return true;
}

function getLengthOf(target: unknown): number | null {
  if (typeof target === "string" || Array.isArray(target)) return target.length;
  if (target instanceof Map || target instanceof Set) return target.size;
  if (target && typeof target === "object" && "length" in target) {
    const len = (target as { length: unknown }).length;
    if (typeof len === "number") return len;
  }
  return null;
}

function isEmptyValue(target: unknown): boolean {
  if (target === null || target === undefined) return true;
  if (typeof target === "string" || Array.isArray(target)) return target.length === 0;
  if (target instanceof Map || target instanceof Set) return target.size === 0;
  if (typeof target === "object") return Object.keys(target as object).length === 0;
  return false;
}

function extractKeys(target: unknown): string[] {
  if (target instanceof Map || target instanceof Set) {
    return Array.from(target.keys()).map((k) => String(k));
  }
  if (target && typeof target === "object") {
    return Object.keys(target as object);
  }
  return [];
}

function normalizeKeyArgs(args: unknown[]): string[] {
  if (args.length === 1 && Array.isArray(args[0])) {
    return args[0].map((k) => String(k));
  }
  if (args.length === 1 && typeof args[0] === "object" && args[0] !== null) {
    return Object.keys(args[0] as object);
  }
  return args.map((k) => String(k));
}

interface AssertionFlags {
  negated: boolean;
  deep: boolean;
  nested: boolean;
  own: boolean;
  any: boolean;
  all: boolean;
  message?: string;
}

export interface ChaiAssertion {
  // Language chains
  readonly to: ChaiAssertion;
  readonly be: ChaiAssertion;
  readonly been: ChaiAssertion;
  readonly is: ChaiAssertion;
  readonly that: ChaiAssertion;
  readonly which: ChaiAssertion;
  readonly and: ChaiAssertion;
  readonly has: ChaiAssertion;
  readonly have: ChaiAssertion;
  readonly with: ChaiAssertion;
  readonly at: ChaiAssertion;
  readonly of: ChaiAssertion;
  readonly same: ChaiAssertion;
  readonly but: ChaiAssertion;
  readonly does: ChaiAssertion;
  readonly still: ChaiAssertion;
  readonly also: ChaiAssertion;
  // Flags
  readonly not: ChaiAssertion;
  readonly deep: ChaiAssertion;
  readonly nested: ChaiAssertion;
  readonly own: ChaiAssertion;
  readonly any: ChaiAssertion;
  readonly all: ChaiAssertion;
  // Assertion properties
  readonly ok: ChaiAssertion;
  readonly true: ChaiAssertion;
  readonly false: ChaiAssertion;
  readonly null: ChaiAssertion;
  readonly undefined: ChaiAssertion;
  readonly NaN: ChaiAssertion;
  readonly exist: ChaiAssertion;
  readonly empty: ChaiAssertion;
  // Assertion methods
  equal(expected: unknown, msg?: string): ChaiAssertion;
  equals(expected: unknown, msg?: string): ChaiAssertion;
  eq(expected: unknown, msg?: string): ChaiAssertion;
  eql(expected: unknown, msg?: string): ChaiAssertion;
  eqls(expected: unknown, msg?: string): ChaiAssertion;
  a(type: string, msg?: string): ChaiAssertion;
  an(type: string, msg?: string): ChaiAssertion;
  include(needle: unknown, msg?: string): ChaiAssertion;
  includes(needle: unknown, msg?: string): ChaiAssertion;
  contain(needle: unknown, msg?: string): ChaiAssertion;
  contains(needle: unknown, msg?: string): ChaiAssertion;
  above(n: number, msg?: string): ChaiAssertion;
  gt(n: number, msg?: string): ChaiAssertion;
  greaterThan(n: number, msg?: string): ChaiAssertion;
  least(n: number, msg?: string): ChaiAssertion;
  gte(n: number, msg?: string): ChaiAssertion;
  below(n: number, msg?: string): ChaiAssertion;
  lt(n: number, msg?: string): ChaiAssertion;
  lessThan(n: number, msg?: string): ChaiAssertion;
  most(n: number, msg?: string): ChaiAssertion;
  lte(n: number, msg?: string): ChaiAssertion;
  within(min: number, max: number, msg?: string): ChaiAssertion;
  closeTo(expected: number, delta: number, msg?: string): ChaiAssertion;
  approximately(expected: number, delta: number, msg?: string): ChaiAssertion;
  lengthOf(n: number, msg?: string): ChaiAssertion;
  length(n: number, msg?: string): ChaiAssertion;
  property(name: string, val?: unknown, msg?: string): ChaiAssertion;
  ownProperty(name: string, val?: unknown, msg?: string): ChaiAssertion;
  keys(...keys: unknown[]): ChaiAssertion;
  key(...keys: unknown[]): ChaiAssertion;
  match(regex: RegExp, msg?: string): ChaiAssertion;
  string(substr: string, msg?: string): ChaiAssertion;
  oneOf(list: unknown[], msg?: string): ChaiAssertion;
  satisfy(matcher: (value: unknown) => boolean, msg?: string): ChaiAssertion;
  throw(errLike?: string | RegExp | (new (...args: never[]) => Error), msg?: string): ChaiAssertion;
  throws(errLike?: string | RegExp | (new (...args: never[]) => Error), msg?: string): ChaiAssertion;
  instanceOf(ctor: new (...args: never[]) => unknown, msg?: string): ChaiAssertion;
  instanceof(ctor: new (...args: never[]) => unknown, msg?: string): ChaiAssertion;
}

function makeAssertion(initialValue: unknown, initialFlags: AssertionFlags): ChaiAssertion {
  let currentValue = initialValue;
  const flags: AssertionFlags = { ...initialFlags };

  function assert(
    cond: boolean,
    posMsg: string,
    negMsg: string,
    expected?: unknown,
    customMsg?: string,
  ): void {
    const passed = flags.negated ? !cond : cond;
    if (!passed) {
      const base = flags.negated ? negMsg : posMsg;
      const prefix = customMsg ?? flags.message;
      throw new AssertionError(
        prefix ? `${prefix}: ${base}` : base,
        currentValue,
        expected,
      );
    }
  }

  function assertEqual(expected: unknown, msg?: string, forceDeep = false): ChaiAssertion {
    const isDeep = forceDeep || flags.deep;
    const eq = isDeep ? deepEqual(currentValue, expected) : currentValue === expected;
    assert(
      eq,
      `expected ${formatVal(currentValue)} to ${isDeep ? "deeply " : ""}equal ${formatVal(expected)}`,
      `expected ${formatVal(currentValue)} not to ${isDeep ? "deeply " : ""}equal ${formatVal(expected)}`,
      expected,
      msg,
    );
    return api;
  }

  function assertType(type: string, msg?: string): ChaiAssertion {
    const expectedType = String(type).toLowerCase();
    const actualType = typeOfValue(currentValue);
    assert(
      actualType === expectedType,
      `expected ${formatVal(currentValue)} to be a ${expectedType} (got ${actualType})`,
      `expected ${formatVal(currentValue)} not to be a ${expectedType}`,
      expectedType,
      msg,
    );
    return api;
  }

  function assertInclude(needle: unknown, msg?: string): ChaiAssertion {
    let found = false;
    if (typeof currentValue === "string") {
      found = currentValue.includes(String(needle));
    } else if (Array.isArray(currentValue)) {
      found = currentValue.some((item) =>
        flags.deep ? deepEqual(item, needle) : item === needle,
      );
    } else if (currentValue instanceof Set) {
      if (flags.deep) {
        for (const item of currentValue) {
          if (deepEqual(item, needle)) {
            found = true;
            break;
          }
        }
      } else {
        found = currentValue.has(needle);
      }
    } else if (currentValue instanceof Map) {
      for (const v of currentValue.values()) {
        if (flags.deep ? deepEqual(v, needle) : v === needle) {
          found = true;
          break;
        }
      }
    } else if (currentValue && typeof currentValue === "object") {
      found = isSubsetMatch(currentValue, needle, flags.deep);
    }
    assert(
      found,
      `expected ${formatVal(currentValue)} to include ${formatVal(needle)}`,
      `expected ${formatVal(currentValue)} not to include ${formatVal(needle)}`,
      needle,
      msg,
    );
    return api;
  }

  function assertNumber(
    op: (a: number, b: number) => boolean,
    threshold: number,
    verb: string,
    msg?: string,
  ): ChaiAssertion {
    const isNum = typeof currentValue === "number" && !Number.isNaN(currentValue);
    assert(
      isNum && op(currentValue as number, threshold),
      `expected ${formatVal(currentValue)} to be ${verb} ${threshold}`,
      `expected ${formatVal(currentValue)} not to be ${verb} ${threshold}`,
      threshold,
      msg,
    );
    return api;
  }

  function assertProperty(
    name: string,
    val: unknown,
    hasValArg: boolean,
    forceOwn: boolean,
    msg?: string,
  ): ChaiAssertion {
    let found = false;
    let propValue: unknown;
    if (flags.nested && !forceOwn) {
      const res = getNestedProperty(currentValue, name);
      found = res.found;
      propValue = res.value;
    } else if (currentValue !== null && currentValue !== undefined && (typeof currentValue === "object" || typeof currentValue === "function")) {
      if (forceOwn || flags.own) {
        found = Object.prototype.hasOwnProperty.call(currentValue, name);
      } else {
        found = name in (currentValue as object);
      }
      if (found) {
        propValue = (currentValue as Record<string, unknown>)[name];
      }
    }

    if (!hasValArg) {
      assert(
        found,
        `expected ${formatVal(currentValue)} to have property ${JSON.stringify(name)}`,
        `expected ${formatVal(currentValue)} not to have property ${JSON.stringify(name)}`,
        name,
        msg,
      );
      if (!flags.negated) {
        currentValue = propValue;
      }
      return api;
    }

    const eq = flags.deep ? deepEqual(propValue, val) : propValue === val;
    assert(
      found && eq,
      `expected ${formatVal(currentValue)} to have property ${JSON.stringify(name)} of ${formatVal(val)}, got ${found ? formatVal(propValue) : "(missing)"}`,
      `expected ${formatVal(currentValue)} not to have property ${JSON.stringify(name)} of ${formatVal(val)}`,
      val,
      msg,
    );
    if (!flags.negated) {
      currentValue = propValue;
    }
    return api;
  }

  function assertKeys(...args: unknown[]): ChaiAssertion {
    const expectedKeys = normalizeKeyArgs(args);
    const actualKeys = extractKeys(currentValue);
    let ok = false;
    if (flags.any) {
      ok = expectedKeys.some((k) => actualKeys.includes(k));
    } else if (flags.all || !flags.negated) {
      // Exact match unless `.include` style or `.any`
      ok =
        expectedKeys.every((k) => actualKeys.includes(k)) &&
        actualKeys.every((k) => expectedKeys.includes(k));
    } else {
      ok = expectedKeys.some((k) => actualKeys.includes(k));
    }
    assert(
      ok,
      `expected ${formatVal(currentValue)} to have ${flags.any ? "any of " : ""}keys ${formatVal(expectedKeys)} (got ${formatVal(actualKeys)})`,
      `expected ${formatVal(currentValue)} not to have ${flags.any ? "any of " : ""}keys ${formatVal(expectedKeys)}`,
      expectedKeys,
    );
    return api;
  }

  function assertThrow(
    errLike?: string | RegExp | (new (...args: never[]) => Error),
    msg?: string,
  ): ChaiAssertion {
    if (typeof currentValue !== "function") {
      throw new AssertionError(
        `expected ${formatVal(currentValue)} to be a function`,
        currentValue,
      );
    }
    let threw = false;
    let caught: unknown;
    try {
      (currentValue as () => unknown)();
    } catch (e) {
      threw = true;
      caught = e;
    }
    const caughtMsg = caught instanceof Error ? caught.message : String(caught);
    let matched = threw;
    if (threw && errLike !== undefined) {
      if (typeof errLike === "string") {
        matched = caughtMsg.includes(errLike);
      } else if (errLike instanceof RegExp) {
        matched = errLike.test(caughtMsg);
      } else if (typeof errLike === "function") {
        matched = caught instanceof errLike;
      }
    }
    assert(
      matched,
      threw
        ? `expected function to throw ${formatVal(errLike)}, got ${formatVal(caughtMsg)}`
        : "expected function to throw an error",
      errLike !== undefined
        ? `expected function not to throw ${formatVal(errLike)}`
        : "expected function not to throw an error",
      errLike,
      msg,
    );
    return api;
  }

  const api = {
    equal: (expected: unknown, msg?: string) => assertEqual(expected, msg, false),
    equals: (expected: unknown, msg?: string) => assertEqual(expected, msg, false),
    eq: (expected: unknown, msg?: string) => assertEqual(expected, msg, false),
    eql: (expected: unknown, msg?: string) => assertEqual(expected, msg, true),
    eqls: (expected: unknown, msg?: string) => assertEqual(expected, msg, true),
    a: assertType,
    an: assertType,
    include: assertInclude,
    includes: assertInclude,
    contain: assertInclude,
    contains: assertInclude,
    above: (n: number, msg?: string) => assertNumber((a, b) => a > b, n, "above", msg),
    gt: (n: number, msg?: string) => assertNumber((a, b) => a > b, n, "above", msg),
    greaterThan: (n: number, msg?: string) => assertNumber((a, b) => a > b, n, "above", msg),
    least: (n: number, msg?: string) => assertNumber((a, b) => a >= b, n, "at least", msg),
    gte: (n: number, msg?: string) => assertNumber((a, b) => a >= b, n, "at least", msg),
    below: (n: number, msg?: string) => assertNumber((a, b) => a < b, n, "below", msg),
    lt: (n: number, msg?: string) => assertNumber((a, b) => a < b, n, "below", msg),
    lessThan: (n: number, msg?: string) => assertNumber((a, b) => a < b, n, "below", msg),
    most: (n: number, msg?: string) => assertNumber((a, b) => a <= b, n, "at most", msg),
    lte: (n: number, msg?: string) => assertNumber((a, b) => a <= b, n, "at most", msg),
    within: (min: number, max: number, msg?: string) => {
      const ok =
        typeof currentValue === "number" &&
        currentValue >= min &&
        currentValue <= max;
      assert(
        ok,
        `expected ${formatVal(currentValue)} to be within ${min}..${max}`,
        `expected ${formatVal(currentValue)} not to be within ${min}..${max}`,
        [min, max],
        msg,
      );
      return api;
    },
    closeTo: (expected: number, delta: number, msg?: string) => {
      const ok =
        typeof currentValue === "number" &&
        Math.abs(currentValue - expected) <= delta;
      assert(
        ok,
        `expected ${formatVal(currentValue)} to be close to ${expected} +/- ${delta}`,
        `expected ${formatVal(currentValue)} not to be close to ${expected} +/- ${delta}`,
        expected,
        msg,
      );
      return api;
    },
    approximately: (expected: number, delta: number, msg?: string) =>
      api.closeTo(expected, delta, msg),
    lengthOf: (n: number, msg?: string) => {
      const len = getLengthOf(currentValue);
      assert(
        len !== null && len === n,
        `expected ${formatVal(currentValue)} to have a length of ${n} (got ${len === null ? "none" : len})`,
        `expected ${formatVal(currentValue)} not to have a length of ${n}`,
        n,
        msg,
      );
      return api;
    },
    length: (n: number, msg?: string) => api.lengthOf(n, msg),
    property(name: string, val?: unknown, msg?: string) {
      return assertProperty(name, val, arguments.length >= 2, false, msg);
    },
    ownProperty(name: string, val?: unknown, msg?: string) {
      return assertProperty(name, val, arguments.length >= 2, true, msg);
    },
    keys: assertKeys,
    key: assertKeys,
    match: (regex: RegExp, msg?: string) => {
      const ok = typeof currentValue === "string" && regex.test(currentValue);
      assert(
        ok,
        `expected ${formatVal(currentValue)} to match ${regex.toString()}`,
        `expected ${formatVal(currentValue)} not to match ${regex.toString()}`,
        regex,
        msg,
      );
      return api;
    },
    string: (substr: string, msg?: string) => {
      const ok = typeof currentValue === "string" && currentValue.includes(substr);
      assert(
        ok,
        `expected ${formatVal(currentValue)} to contain string ${JSON.stringify(substr)}`,
        `expected ${formatVal(currentValue)} not to contain string ${JSON.stringify(substr)}`,
        substr,
        msg,
      );
      return api;
    },
    oneOf: (list: unknown[], msg?: string) => {
      const ok = Array.isArray(list) && list.some((item) =>
        flags.deep ? deepEqual(item, currentValue) : item === currentValue,
      );
      assert(
        ok,
        `expected ${formatVal(currentValue)} to be one of ${formatVal(list)}`,
        `expected ${formatVal(currentValue)} not to be one of ${formatVal(list)}`,
        list,
        msg,
      );
      return api;
    },
    satisfy: (matcher: (value: unknown) => boolean, msg?: string) => {
      const ok = Boolean(matcher(currentValue));
      assert(
        ok,
        `expected ${formatVal(currentValue)} to satisfy matcher`,
        `expected ${formatVal(currentValue)} not to satisfy matcher`,
        undefined,
        msg,
      );
      return api;
    },
    throw: assertThrow,
    throws: assertThrow,
    instanceOf: (ctor: new (...args: never[]) => unknown, msg?: string) => {
      const ok = currentValue instanceof ctor;
      assert(
        ok,
        `expected ${formatVal(currentValue)} to be an instance of ${ctor.name || "Constructor"}`,
        `expected ${formatVal(currentValue)} not to be an instance of ${ctor.name || "Constructor"}`,
        ctor.name,
        msg,
      );
      return api;
    },
    instanceof: (ctor: new (...args: never[]) => unknown, msg?: string) =>
      api.instanceOf(ctor, msg),
  } as ChaiAssertion;

  // Bind language chain getters returning `api`
  for (const chain of [
    "to",
    "be",
    "been",
    "is",
    "that",
    "which",
    "and",
    "has",
    "have",
    "with",
    "at",
    "of",
    "same",
    "but",
    "does",
    "still",
    "also",
  ]) {
    Object.defineProperty(api, chain, {
      get: () => api,
      enumerable: true,
    });
  }

  // Flag setters (mutate cloned chain state so `.not.to.equal(...)` works)
  Object.defineProperty(api, "not", {
    get: () => {
      flags.negated = !flags.negated;
      return api;
    },
    enumerable: true,
  });
  Object.defineProperty(api, "deep", {
    get: () => {
      flags.deep = true;
      return api;
    },
    enumerable: true,
  });
  Object.defineProperty(api, "nested", {
    get: () => {
      flags.nested = true;
      return api;
    },
    enumerable: true,
  });
  Object.defineProperty(api, "own", {
    get: () => {
      flags.own = true;
      return api;
    },
    enumerable: true,
  });
  Object.defineProperty(api, "any", {
    get: () => {
      flags.any = true;
      return api;
    },
    enumerable: true,
  });
  Object.defineProperty(api, "all", {
    get: () => {
      flags.all = true;
      return api;
    },
    enumerable: true,
  });

  // Assertion properties
  Object.defineProperty(api, "ok", {
    get: () => {
      assert(
        Boolean(currentValue),
        `expected ${formatVal(currentValue)} to be truthy`,
        `expected ${formatVal(currentValue)} to be falsy`,
        true,
      );
      return api;
    },
    enumerable: true,
  });
  Object.defineProperty(api, "true", {
    get: () => {
      assert(
        currentValue === true,
        `expected ${formatVal(currentValue)} to be true`,
        `expected ${formatVal(currentValue)} not to be true`,
        true,
      );
      return api;
    },
    enumerable: true,
  });
  Object.defineProperty(api, "false", {
    get: () => {
      assert(
        currentValue === false,
        `expected ${formatVal(currentValue)} to be false`,
        `expected ${formatVal(currentValue)} not to be false`,
        false,
      );
      return api;
    },
    enumerable: true,
  });
  Object.defineProperty(api, "null", {
    get: () => {
      assert(
        currentValue === null,
        `expected ${formatVal(currentValue)} to be null`,
        `expected ${formatVal(currentValue)} not to be null`,
        null,
      );
      return api;
    },
    enumerable: true,
  });
  Object.defineProperty(api, "undefined", {
    get: () => {
      assert(
        currentValue === undefined,
        `expected ${formatVal(currentValue)} to be undefined`,
        `expected ${formatVal(currentValue)} not to be undefined`,
        undefined,
      );
      return api;
    },
    enumerable: true,
  });
  Object.defineProperty(api, "NaN", {
    get: () => {
      assert(
        Number.isNaN(currentValue),
        `expected ${formatVal(currentValue)} to be NaN`,
        `expected ${formatVal(currentValue)} not to be NaN`,
        NaN,
      );
      return api;
    },
    enumerable: true,
  });
  Object.defineProperty(api, "exist", {
    get: () => {
      assert(
        currentValue !== null && currentValue !== undefined,
        `expected ${formatVal(currentValue)} to exist`,
        `expected ${formatVal(currentValue)} not to exist`,
      );
      return api;
    },
    enumerable: true,
  });
  Object.defineProperty(api, "empty", {
    get: () => {
      assert(
        isEmptyValue(currentValue),
        `expected ${formatVal(currentValue)} to be empty`,
        `expected ${formatVal(currentValue)} not to be empty`,
      );
      return api;
    },
    enumerable: true,
  });

  return api;
}

export type ExpectFunction = ((actual: unknown, message?: string) => ChaiAssertion) & {
  fail(message?: string): never;
};

export function createExpect(): ExpectFunction {
  const fn = ((actual: unknown, message?: string): ChaiAssertion =>
    makeAssertion(actual, {
      negated: false,
      deep: false,
      nested: false,
      own: false,
      any: false,
      all: false,
      message,
    })) as ExpectFunction;

  fn.fail = (message = "Assertion failed"): never => {
    throw new AssertionError(message);
  };

  return fn;
}

// ---------------------------------------------------------------------------
// Postman `pm.response.to.*` Response Assertion Builder
// ---------------------------------------------------------------------------

// Every assertion on a response body parses the same text. Assertions only
// read the parsed value, so each response is parsed once and shared by every
// script level and assertion. (`pm.response.json()` keeps its own parse per
// script, because scripts may change the object it returns.)
const responseJsonCache = new WeakMap<
  HttpResponseData,
  { ok: true; value: unknown } | { ok: false; message: string }
>();

function parseResponseJsonCached(
  response: HttpResponseData,
): { ok: true; value: unknown } | { ok: false; message: string } {
  const hit = responseJsonCache.get(response);
  if (hit) return hit;
  let parsed: { ok: true; value: unknown } | { ok: false; message: string };
  try {
    parsed = { ok: true, value: JSON.parse(response.bodyText) };
  } catch (err) {
    parsed = { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  responseJsonCache.set(response, parsed);
  return parsed;
}

function makeResponseAssertion(response: HttpResponseData, negated = false) {
  function check(cond: boolean, posMsg: string, negMsg: string, expected?: unknown) {
    const passed = negated ? !cond : cond;
    if (!passed) {
      throw new AssertionError(negated ? negMsg : posMsg, response.status, expected);
    }
  }

  function findHeader(name: string): string | undefined {
    const lower = name.toLowerCase();
    const found = response.headers.find((h) => h.name.toLowerCase() === lower);
    return found?.value;
  }

  function parseJsonSafe(): unknown {
    const parsed = parseResponseJsonCached(response);
    if (!parsed.ok) {
      throw new AssertionError(`expected response body to be valid JSON: ${parsed.message}`);
    }
    return parsed.value;
  }

  const have = {
    status(expected: number | string) {
      if (typeof expected === "number") {
        check(
          response.status === expected,
          `expected response to have status code ${expected} but got ${response.status}`,
          `expected response not to have status code ${expected}`,
          expected,
        );
      } else {
        const lower = expected.toLowerCase();
        check(
          response.statusText.toLowerCase() === lower,
          `expected response to have status reason ${JSON.stringify(expected)} but got ${JSON.stringify(response.statusText)}`,
          `expected response not to have status reason ${JSON.stringify(expected)}`,
          expected,
        );
      }
      return api;
    },
    header(name: string, expectedValue?: string | RegExp) {
      const val = findHeader(name);
      if (expectedValue === undefined) {
        check(
          val !== undefined,
          `expected response to have header ${JSON.stringify(name)}`,
          `expected response not to have header ${JSON.stringify(name)}`,
          name,
        );
      } else if (expectedValue instanceof RegExp) {
        check(
          val !== undefined && expectedValue.test(val),
          `expected header ${JSON.stringify(name)} to match ${expectedValue.toString()}, got ${formatVal(val)}`,
          `expected header ${JSON.stringify(name)} not to match ${expectedValue.toString()}`,
          expectedValue,
        );
      } else {
        check(
          val !== undefined && val === expectedValue,
          `expected header ${JSON.stringify(name)} to equal ${JSON.stringify(expectedValue)}, got ${formatVal(val)}`,
          `expected header ${JSON.stringify(name)} not to equal ${JSON.stringify(expectedValue)}`,
          expectedValue,
        );
      }
      return api;
    },
    body(expected?: string | RegExp) {
      if (expected === undefined) {
        check(
          response.bodyText.length > 0,
          "expected response to have a body",
          "expected response not to have a body",
        );
      } else if (expected instanceof RegExp) {
        check(
          expected.test(response.bodyText),
          `expected response body to match ${expected.toString()}`,
          `expected response body not to match ${expected.toString()}`,
          expected,
        );
      } else {
        check(
          response.bodyText === expected,
          `expected response body to equal ${formatVal(expected)}`,
          `expected response body not to equal ${formatVal(expected)}`,
          expected,
        );
      }
      return api;
    },
    jsonBody(pathOrExpected?: string | unknown, expectedValue?: unknown) {
      const parsed = parseJsonSafe();
      if (arguments.length === 0) {
        return api;
      }
      if (typeof pathOrExpected === "string") {
        const res = getNestedProperty(parsed, pathOrExpected);
        if (arguments.length === 1) {
          check(
            res.found,
            `expected JSON body to have property ${JSON.stringify(pathOrExpected)}`,
            `expected JSON body not to have property ${JSON.stringify(pathOrExpected)}`,
            pathOrExpected,
          );
        } else {
          check(
            res.found && deepEqual(res.value, expectedValue),
            `expected JSON body property ${JSON.stringify(pathOrExpected)} to equal ${formatVal(expectedValue)}, got ${res.found ? formatVal(res.value) : "(missing)"}`,
            `expected JSON body property ${JSON.stringify(pathOrExpected)} not to equal ${formatVal(expectedValue)}`,
            expectedValue,
          );
        }
      } else {
        check(
          deepEqual(parsed, pathOrExpected),
          `expected JSON body to equal ${formatVal(pathOrExpected)}, got ${formatVal(parsed)}`,
          `expected JSON body not to equal ${formatVal(pathOrExpected)}`,
          pathOrExpected,
        );
      }
      return api;
    },
  };

  const be = {
    get ok() {
      check(
        response.status === 200,
        `expected response status to be 200 OK, got ${response.status}`,
        "expected response status not to be 200 OK",
        200,
      );
      return api;
    },
    get info() {
      check(
        response.status >= 100 && response.status < 200,
        `expected response status to be 1xx, got ${response.status}`,
        `expected response status not to be 1xx`,
      );
      return api;
    },
    get success() {
      check(
        response.status >= 200 && response.status < 300,
        `expected response status to be 2xx, got ${response.status}`,
        `expected response status not to be 2xx`,
      );
      return api;
    },
    get redirection() {
      check(
        response.status >= 300 && response.status < 400,
        `expected response status to be 3xx, got ${response.status}`,
        `expected response status not to be 3xx`,
      );
      return api;
    },
    get clientError() {
      check(
        response.status >= 400 && response.status < 500,
        `expected response status to be 4xx, got ${response.status}`,
        `expected response status not to be 4xx`,
      );
      return api;
    },
    get serverError() {
      check(
        response.status >= 500 && response.status < 600,
        `expected response status to be 5xx, got ${response.status}`,
        `expected response status not to be 5xx`,
      );
      return api;
    },
    get error() {
      check(
        response.status >= 400,
        `expected response status to be an error (>=400), got ${response.status}`,
        `expected response status not to be an error`,
      );
      return api;
    },
    get json() {
      const ct = findHeader("content-type") ?? "";
      const isJsonCt = ct.toLowerCase().includes("json");
      const validJson = parseResponseJsonCached(response).ok;
      check(
        isJsonCt || validJson,
        "expected response to be JSON",
        "expected response not to be JSON",
      );
      return api;
    },
    get accepted() {
      return have.status(202);
    },
    get badRequest() {
      return have.status(400);
    },
    get unauthorized() {
      return have.status(401);
    },
    get forbidden() {
      return have.status(403);
    },
    get notFound() {
      return have.status(404);
    },
    get withBody() {
      return have.body();
    },
  };

  const api = {
    have,
    be,
    get not() {
      return makeResponseAssertion(response, !negated);
    },
    get with() {
      return api;
    },
    get and() {
      return api;
    },
    get to() {
      return api;
    },
    status: have.status,
    header: have.header,
    body: have.body,
    jsonBody: have.jsonBody,
  };

  return api;
}

export function createResponseToAssertion(response: HttpResponseData) {
  return makeResponseAssertion(response, false);
}
