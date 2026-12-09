/**
 * Host facade, connectivity, and Context Protocol binding for a session.
 */

import type { Host } from '../../domain/model/session'
import type { ApplicationRuntime } from '../context'
import type { SessionRuntime } from '../session'
import { createRequestHandler } from '../resolution/request-handler'

/**
 * Manages the stable host facade, current adapter host, owner environment tracking,
 * connectivity watcher, and Context Protocol request listener of a session.
 */
export class SessionHostBinding {
    readonly facade: Host
    private rawHost: Host
    private connectedOwner: object | undefined
    private detachConnectivity: (() => void) | null = null
    private detachRequestHandler: (() => void) | null = null

    constructor(
        private readonly runtime: ApplicationRuntime,
        initialHost: Host,
    ) {
        this.rawHost = initialHost
        this.rememberConnectedOwner()

        const self = this
        this.facade = {
            kind: initialHost.kind,
            get isConnected(): boolean {
                return self.rawHost.isConnected
            },
            get parent(): Host | null {
                return self.rawHost.parent
            },
            native: () => self.rawHost.native(),
            on: (type, listener, options) => self.rawHost.on(type, listener, options),
        }
    }

    /** The adapter host the session is currently bound to. */
    get adapterHost(): Host {
        return this.rawHost
    }

    /** Keep the last connected environment across adoption and suspension. */
    rememberConnectedOwner(): void {
        this.connectedOwner = this.runtime.ports.host.connectivity.ownerOf?.(this.rawHost)
    }

    /** Check whether a replacement is in the same environment as the last connected host. */
    canRecoverOn(host: Host): boolean {
        const owner = this.runtime.ports.host.connectivity.ownerOf?.(host)
        return (
            this.connectedOwner === undefined ||
            owner === undefined ||
            this.connectedOwner === owner
        )
    }

    /** Bind the session to a different host (keyed resuscitation). */
    rebind(host: Host): void {
        this.rawHost = host
        this.rememberConnectedOwner()
    }

    /** Make the session answer `context-request` events on the current host. */
    attachContextRequest(session: SessionRuntime<any>): void {
        this.detachContextRequest()
        this.detachRequestHandler = this.runtime.ports.host.scope.onRequest(
            this.rawHost,
            createRequestHandler(this.runtime, session),
        )
    }

    /** Stop answering `context-request` events. */
    detachContextRequest(): void {
        this.detachRequestHandler?.()
        this.detachRequestHandler = null
    }

    /** Remember the cancellation handle of the connectivity watcher. */
    setConnectivityWatcher(cancel: () => void): void {
        this.detachConnectivity?.()
        this.detachConnectivity = cancel
    }

    /** Detach both connectivity and Context Protocol listeners. */
    dispose(): void {
        this.detachConnectivity?.()
        this.detachConnectivity = null
        this.detachContextRequest()
    }
}
