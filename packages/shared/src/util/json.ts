/**
 * A value parsed from JSON whose shape is not known statically: agent event lines, run records
 * written by other processes, iter documents that tests mutate into invalid shapes on purpose.
 * Access is dynamic by design; callers coerce or validate at the point of use.
 * Prefer a concrete type or `unknown` wherever the shape is known.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type LooseJson = any;
