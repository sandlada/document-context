/**
 * Eager provider preparation state machine for a session.
 */

import { DocumentContextError } from '../../domain/model/errors'
import type { ProviderRegistration } from '../../domain/model/blueprint'
import type { SessionRuntime } from '../session'
import { resolveProviderValue } from '../resolution/factory-runner'
import { assertUsesResolvable, detectUsesCycle } from '../resolution/uses-graph'

type ProviderPreparationStage =
    | { kind: 'idle' }
    | { kind: 'waiting'; done: Promise<void> }
    | { kind: 'failed'; error: unknown }

interface ProviderPreparationPlan {
    readonly eager: readonly ProviderRegistration[]
    next: number
    stage: ProviderPreparationStage
}

/**
 * Coordinates sequential eager provider preparation across host reconnections and resumes.
 */
export class ProviderPreparationRunner {
    private plan: ProviderPreparationPlan | undefined

    constructor(private readonly session: SessionRuntime<any>) {}

    /**
     * Prepare eager providers in registration order, sharing work already started before a host change.
     *
     * @returns A promise when preparation is in flight, or `undefined` when nothing remains.
     */
    prepare(): Promise<void> | undefined {
        if (!this.canPrepare()) {
            return undefined
        }
        const plan = (this.plan ??= this.createPlan())
        if (plan.stage.kind === 'failed') {
            throw plan.stage.error
        }
        if (plan.stage.kind === 'waiting') {
            return plan.stage.done.then(() => this.prepare())
        }
        if (plan.next === plan.eager.length) {
            return undefined
        }
        const done = this.runEager(plan).then(
            () => {
                plan.stage = { kind: 'idle' }
            },
            (error: unknown) => {
                plan.stage = { kind: 'failed', error }
                throw error
            },
        )
        plan.stage = { kind: 'waiting', done }
        return done
    }

    private createPlan(): ProviderPreparationPlan {
        if (detectUsesCycle(this.session.blueprint.providers)) {
            throw new DocumentContextError(
                'CIRCULAR_DEPENDENCY',
                'The declared dependencies of this blueprint contain a cycle.',
            )
        }
        assertUsesResolvable(this.session.owner, this.session)
        return {
            eager: this.session.blueprint.providers.filter((registration) => registration.eager),
            next: 0,
            stage: { kind: 'idle' },
        }
    }

    private canPrepare(): boolean {
        return (
            !this.session.isDisposed &&
            (this.session.status !== 'suspended' ||
                this.session.keyedTransition?.kind === 'resuming') &&
            this.session.owner.ports.host.connectivity.isConnected(this.session.adapterHost)
        )
    }

    private async runEager(plan: ProviderPreparationPlan): Promise<void> {
        while (this.canPrepare()) {
            const registration = plan.eager[plan.next]
            if (registration === undefined) {
                return
            }
            if (this.session.owner.singletons.accepts(this.session, registration)) {
                await resolveProviderValue(this.session.owner, this.session, registration)
            }
            plan.next += 1
        }
    }
}
