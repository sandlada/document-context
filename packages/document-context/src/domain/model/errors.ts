/**
 * Error taxonomy for `@sandlada/document-context`.
 *
 * Every failure carries a stable {@link ErrorCode}. Branch on `code`, not message text.
 * Cancellation (unsubscribing from `inject$` / `injectAll$`) is **not** an error.
 *
 * Where a code appears (one path per failure):
 *
 * | Code | Typical trigger | Surface |
 * | :--- | :--- | :--- |
 * | `UNCONNECTED_HOST` | `mount` on a disconnected element; anonymous session confirmed disconnect during init | throw / `ready` reject |
 * | `HOST_INVALID` | Invalid mount target; no `document` for root verbs; SSR `inject` on non-session target | throw |
 * | `TOKEN_INVALID` | Public name not `namespace:name` | throw |
 * | `KEYED_CONFLICT` | Two connected hosts share a keyed token; same-host conflict with `onConflict: 'throw'` | throw |
 * | `SINGLETON_CONFLICT` | Duplicate singleton in one Application (first wins) | `errors$` |
 * | `UNKNOWN_SERVICE` | Session-target `inject` without provider and without `wait`; unresolvable `uses`; SSR element `inject` | Promise / stream / `ready` reject |
 * | `CIRCULAR_DEPENDENCY` | `uses` cycle or dynamic wait cycle | `ready` / Promise / stream reject |
 * | `DISPOSED_SESSION` | `inject` on disposed session; pending when Application releases | Promise / stream reject |
 * | `HOOK_ERROR` | Non-mount hook failure (`onSuspend`, `onResume`, `onAdopt`, `onDispose`) | `errors$` |
 * | `INVALID_OPTIONS` | Illegal mount options (e.g. `Infinity` TTL without `pinned`) | throw |
 * | `PENDING_LIMIT_EXCEEDED` | Too many pending injections in one Application | Promise / stream reject |
 * | `FOREIGN_SESSION` | Verb on a session owned by another Application | throw |
 *
 * `onMount` / eager factory failure rejects `ready` and disposes (not `HOOK_ERROR`).
 * `MountOptions.signal` abort during `starting` rejects `ready` with `signal.reason` (E-1; no `MOUNT_ABORTED`).
 */

export type ErrorCode =
    | 'UNCONNECTED_HOST'
    | 'HOST_INVALID'
    | 'TOKEN_INVALID'
    | 'KEYED_CONFLICT'
    | 'SINGLETON_CONFLICT'
    | 'UNKNOWN_SERVICE'
    | 'CIRCULAR_DEPENDENCY'
    | 'DISPOSED_SESSION'
    | 'HOOK_ERROR'
    | 'INVALID_OPTIONS'
    | 'PENDING_LIMIT_EXCEEDED'
    | 'FOREIGN_SESSION'

export interface DocumentContextErrorOptions extends ErrorOptions {
    readonly details?: Readonly<Record<string, unknown>>
    readonly dropped?: number
}

/**
 * The single error type produced by this library.
 *
 * Cancellation is **not** an error: unsubscribing from `inject$` never produces one of these.
 */
export class DocumentContextError extends Error {
    /** Stable machine-readable identity of the failure. */
    readonly code: ErrorCode
    /** Structured context about the failure. Never contains secrets. */
    readonly details: Readonly<Record<string, unknown>> | undefined
    /** Number of buffered entries that were dropped before this one (only used by `errors$`). */
    readonly dropped: number | undefined

    constructor(code: ErrorCode, message: string, options?: DocumentContextErrorOptions) {
        super(
            message,
            options !== undefined && 'cause' in options ? { cause: options.cause } : undefined,
        )
        this.name = 'DocumentContextError'
        this.code = code
        this.details = options?.details
        this.dropped = options?.dropped
    }
}

/**
 * Narrow an unknown value to a {@link DocumentContextError}.
 *
 * @param value - The value to test.
 * @returns `true` when `value` is a `DocumentContextError`.
 */
export function isDocumentContextError(value: unknown): value is DocumentContextError {
    return value instanceof DocumentContextError
}

/**
 * Wrap an arbitrary thrown value into a {@link DocumentContextError} without losing the original.
 *
 * @param value - The caught value.
 * @param code - The code to use when `value` is not already a `DocumentContextError`.
 * @param message - The message used when `value` is not an `Error`.
 * @returns A `DocumentContextError` carrying the original value in `cause` and `details.cause`.
 */
export function toDocumentContextError(
    value: unknown,
    code: ErrorCode,
    message: string,
): DocumentContextError {
    if (isDocumentContextError(value)) {
        return value
    }
    const errorMessage = value instanceof Error ? value.message : message
    return new DocumentContextError(code, errorMessage, {
        cause: value,
        details: { cause: value },
    })
}
