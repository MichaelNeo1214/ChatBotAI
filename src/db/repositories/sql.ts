import type { SQLInputValue } from 'node:sqlite';

/**
 * Bind-safe coercion for values coming out of dynamically-keyed field objects.
 *
 * The update helpers build `SET key = ?` clauses from `Object.entries(fields)`,
 * so each value is typed `unknown`. Handing that to a prepared statement is a
 * compile error and a runtime hazard at once: node:sqlite accepts only `null`,
 * `number`, `bigint`, `string` and `ArrayBufferView`. Anything else is rejected
 * here with a clear message instead of an opaque binding failure deep in the
 * driver. `undefined` deliberately throws rather than binding `null`, because
 * callers already skip undefined fields and a silent null would overwrite data.
 */
export function toSqlValue(value: unknown): SQLInputValue {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'number':
    case 'bigint':
      return value;
    case 'boolean':
      return value ? 1 : 0;
    default:
      break;
  }
  // Normalise any view (typed array or DataView) to bytes, the shape
  // node:sqlite binds for BLOB parameters.
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError(`Cannot bind ${Object.prototype.toString.call(value)} to a SQLite statement`);
}
