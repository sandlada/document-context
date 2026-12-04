import { DocumentContextError } from '../domain/model/errors'
import type { Host } from '../domain/model/session'
import type { ApplicationRuntime } from './context'
import type { SessionRuntime } from './session'

interface InjectionTargetLifetime {
    readonly host: Host
    readonly origin: SessionRuntime | null
    readonly wait: boolean
}

/** Distinguish a confirmed disconnect from a node that was moved within the current task. */
export function watchInjectionConnection(
    runtime: ApplicationRuntime,
    host: Host,
    { wait, connected, reject }: {
        readonly wait: boolean
        readonly connected?: () => void
        readonly reject: (reason: DocumentContextError) => void
    },
): () => void {
    const { connectivity, scheduler } = runtime.ports.host
    let cancelCheck: (() => void) | undefined
    const check = (): void => {
        if (wait) {
            return
        }
        cancelCheck ??= scheduler.microtask(() => {
            cancelCheck = undefined
            if (connectivity.isConnected(host)) {
                connected?.()
            } else {
                reject(new DocumentContextError('UNCONNECTED_HOST', 'The injection target disconnected.'))
            }
        })
    }
    const detach = connectivity.subscribe(host, (isConnected) => {
        if (isConnected) {
            connected?.()
        } else {
            check()
        }
    })
    if (!connectivity.isConnected(host)) {
        check()
    }
    return () => {
        detach()
        cancelCheck?.()
    }
}

/** Keep watching a target after a provider has been selected and while it prepares the value. */
export function followInjectionTarget<T>(
    runtime: ApplicationRuntime,
    { host, origin, wait }: InjectionTargetLifetime,
    value: Promise<T>,
): { promise: Promise<T>; cancel: () => void } {
    let fulfill!: (resolved: T) => void
    let fail!: (reason: unknown) => void
    const promise = new Promise<T>((resolve, reject) => {
        fulfill = resolve
        fail = reject
    })
    let finished = false
    let stopConnection: (() => void) | undefined
    const signal = origin?.abortSignal ?? runtime.releaseSignal
    const abort = (): void => reject(signal.reason)
    const cancel = (): void => {
        if (!finished) {
            finished = true
            signal.removeEventListener('abort', abort)
            stopConnection?.()
        }
    }
    const reject = (error: unknown): void => {
        if (!finished) {
            cancel()
            fail(error)
        }
    }

    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) {
        abort()
    } else if (origin === null && !wait) {
        stopConnection = watchInjectionConnection(runtime, host, { wait, reject })
    }

    void value.then((resolved) => {
        if (!finished) {
            cancel()
            fulfill(resolved)
        }
    }, reject)

    return { promise, cancel }
}
