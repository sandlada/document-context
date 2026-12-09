/**
 * Multi-value injection ordering helpers.
 */

import type { ApplicationRuntime, InjectDirection, MultiCaptureGroup } from './context'
import { resolveProviderValue } from './resolution/factory-runner'

/**
 * Resolve captured local and foreign multi-value groups in the requested scope order.
 *
 * Host groups reverse when `direction === 'from-top-to-bottom'`; registrations and callback
 * values emitted on the same host keep their original order.
 *
 * @param runtime - The application runtime.
 * @param groups - Captured groups in bottom-to-top host order.
 * @param direction - The order along the scope chain.
 * @returns The settled values in the requested order.
 */
export async function resolveCapturedMultiGroups(
    runtime: ApplicationRuntime,
    groups: readonly MultiCaptureGroup[],
    direction: InjectDirection,
): Promise<unknown[]> {
    const ordered = direction === 'from-top-to-bottom' ? [...groups].reverse() : groups
    const values: unknown[] = []
    for (const group of ordered) {
        if (group.kind === 'local') {
            for (const registration of group.registrations) {
                values.push(await resolveProviderValue(runtime, group.session, registration))
            }
        } else {
            const settled = await Promise.all(group.values)
            values.push(...settled)
        }
    }
    return values
}
