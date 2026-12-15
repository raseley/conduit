/**
 * How a failure is written to the log: an expected one without its stack.
 *
 * While a game server or the network is down, the same few failures come back on
 * every retry. They are expected, and where in the code they surfaced says
 * nothing, so their log lines carry the name, message and code only. Anything
 * unexpected keeps its `Error`, and with it the stack.
 */

import { ConnectionError } from "@conduit/rustplus-client";

/**
 * An expected failure as it is logged, in an `err` field. `type` is the name
 * the host's logger (pino) gives that part of an error it serializes itself, so
 * every `err` in the log has the same shape.
 */
export interface LoggedFailure {
  type: string;
  message: string;
  /** Node's, or the service's, own code for what failed (`ECONNREFUSED`, 50013). */
  code?: string | number;
}

/**
 * The value for a log call's `err` field: a {@link LoggedFailure} for an
 * expected connection failure, and anything else as it is, to be logged with
 * its stack.
 *
 * Expected is a `ConnectionError` the client raised itself (no cause), or one
 * whose cause has a code: what the network said. A cause without a code (the
 * WebSocket could not even be constructed) is a fault in Conduit or its setup.
 */
export function errorForLog(err: unknown): unknown {
  if (!(err instanceof ConnectionError)) return err;
  const expected = causeOf(err) === undefined || failureCode(err) !== undefined;
  return expected ? failureForLog(err) : err;
}

/**
 * An error as a {@link LoggedFailure}, whatever it is: for a caller that knows
 * the failure is an expected one ({@link errorForLog} judges connection
 * failures itself).
 */
export function failureForLog(err: Error): LoggedFailure {
  const code = failureCode(err);
  // No prototype: pino serializes any object with a message as an error, and
  // would name the type after its constructor ("Object") instead of ours.
  const failure = Object.create(null) as LoggedFailure;
  failure.type = err.name;
  failure.message = failureMessage(err);
  if (code !== undefined) failure.code = code;
  return failure;
}

/**
 * The code that says what failed: the error's own, or else its cause's. When
 * Node tried every address of a host, that is an `AggregateError`, whose code
 * may be only on the errors inside it.
 */
export function failureCode(err: unknown): string | number | undefined {
  const cause = causeOf(err);
  for (const e of [err, ...errorsIn(err), cause, ...errorsIn(cause)]) {
    const code = (e as { code?: unknown } | null | undefined)?.code;
    if ((typeof code === "string" && code !== "") || typeof code === "number") return code;
  }
  return undefined;
}

/**
 * What tells one cause of failure from another, to log each once: the error's
 * name with its code, or with its message when it has none.
 */
export function failureKey(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  return `${name} ${failureCode(err) ?? failureMessage(err)}`;
}

/**
 * The error's message, or when it is empty one that still says what failed. It
 * is empty when every address of a host failed: Node leaves the
 * `AggregateError`'s own message empty, and the reasons on the errors inside it.
 */
function failureMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = causeOf(err);
  const inside = [...errorsIn(err), ...errorsIn(cause)].map(messageOf).filter(Boolean);
  return err.message || messageOf(cause) || inside.join("; ") || String(failureCode(err) ?? "");
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : "";
}

function causeOf(err: unknown): unknown {
  return err instanceof Error ? err.cause : undefined;
}

/** The errors an `AggregateError` holds; none for any other value. */
function errorsIn(err: unknown): unknown[] {
  return err instanceof AggregateError ? err.errors : [];
}
