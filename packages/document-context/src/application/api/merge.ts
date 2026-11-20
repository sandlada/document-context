/**
 * `merge` — the pure deep-merge helper (Phase 1 exception: not data-last).
 *
 * Never writes to a session and never deletes keys omitted from `patch`. Use inside `update` when
 * nested fields need merging — `update` itself always replaces the whole snapshot.
 */

import { isPlainObject, NON_COPIED_KEYS } from '../../domain/model/blueprint'

/**
 * Deep-merge two values.
 *
 * Plain objects merge key by key recursively. Arrays, `null`, dates and other non-plain values in
 * `patch` replace the corresponding key wholesale. Keys the patch omits are kept. The forbidden
 * keys `__proto__`, `constructor` and `prototype` are never merged.
 *
 * @example
 * ```ts
 * import { merge } from '@sandlada/document-context'
 *
 * interface AppConfig {
 *     readonly theme: 'light' | 'dark'
 *     readonly features: {
 *         readonly analytics: boolean
 *         readonly betaUI: boolean
 *     }
 * }
 *
 * const baseConfig: AppConfig = {
 *     theme: 'light',
 *     features: { analytics: true, betaUI: false },
 * }
 *
 * // Deep merge nested patch without mutating baseConfig
 * const merged = merge(baseConfig, {
 *     theme: 'dark' as const,
 *     features: { betaUI: true },
 * })
 *
 * console.log(merged)
 * // { theme: 'dark', features: { analytics: true, betaUI: true } }
 * ```
 *
 * @param base - The base value.
 * @param patch - The patch value.
 * @returns The merged value.
 * @throws An `Error` when a circular reference is detected.
 */
export function merge<T extends object>(base: T, patch: Partial<T>): T
export function merge<T extends object, P extends object>(base: T, patch: P): T & P
export function merge<T extends object>(base: T, patch: object): T {
    return mergeValue(base, patch, new Set<object>()) as T
}

function mergeValue(base: unknown, patch: unknown, stack: Set<object>): unknown {
    if (!isPlainObject(patch)) {
        return patch
    }
    const baseIsPlain = isPlainObject(base)
    if (stack.has(patch) || (baseIsPlain && stack.has(base as object))) {
        throw new Error('merge: circular reference detected')
    }
    stack.add(patch)
    if (baseIsPlain) {
        stack.add(base as object)
    }
    try {
        const result: Record<string, unknown> = Object.create(
            (baseIsPlain ? Object.getPrototypeOf(base) : Object.getPrototypeOf(patch)) as object | null,
        )
        if (baseIsPlain) {
            for (const [key, value] of Object.entries(base as Record<string, unknown>)) {
                if (NON_COPIED_KEYS.has(key)) {
                    continue
                }
                result[key] = isPlainObject(value) ? mergeValue(value, {}, stack) : value
            }
        }
        for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
            if (NON_COPIED_KEYS.has(key)) {
                continue
            }
            result[key] = isPlainObject(value)
                ? mergeValue(result[key], value, stack)
                : value
        }
        return result
    } finally {
        stack.delete(patch)
        if (baseIsPlain) {
            stack.delete(base as object)
        }
    }
}
