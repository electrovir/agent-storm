import {AiProvider} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {extractErrorMessage, getEnumValues, log} from '@augment-vir/common';
import {convertDuration} from 'date-vir';
import {providerLabels, type CliUpdate} from '../build-api.js';
import {type ProviderAdapter} from './providers/provider-session.js';

/**
 * Tracks which providers' CLIs have a newer version, and installs one at most once at a time per
 * provider, whichever window asked. `onChange` reports each update starting and ending, so every
 * window shows the same progress.
 */
export function createCliUpdates({
    providers,
    onChange,
    onUpdated,
}: Readonly<{
    providers: Readonly<Record<AiProvider, ProviderAdapter>>;
    onChange(cliUpdates: CliUpdate[]): void;
    /** Runs once a provider's CLI updates, before `onChange` reports it. */
    onUpdated(provider: AiProvider): Promise<void>;
}>) {
    /** Each provider's last update check, with when it started. */
    const checks = new Map<
        AiProvider,
        Readonly<{
            startedAt: number;
            result: ReturnType<NonNullable<ProviderAdapter['cliUpdater']>['findUpdate']>;
        }>
    >();
    const updatingProviders = new Set<AiProvider>();
    /** Why each provider's last update failed, until its next one starts. */
    const failures = new Map<AiProvider, string>();

    function findUpdate(provider: AiProvider) {
        const existing = checks.get(provider);
        if (
            existing &&
            Date.now() - existing.startedAt <
                convertDuration(
                    {
                        minutes: 30,
                    },
                    {
                        milliseconds: true,
                    },
                ).milliseconds
        ) {
            return existing.result;
        }
        const cliUpdater = providers[provider].cliUpdater;
        const result = cliUpdater
            ? /** Offline, or the CLI isn't installed: either way, nothing to update to. */
              cliUpdater.findUpdate().catch(() => undefined)
            : Promise.resolve(undefined);
        checks.set(provider, {
            startedAt: Date.now(),
            result,
        });
        return result;
    }

    async function list() {
        const updates = await Promise.all(
            getEnumValues(AiProvider).map(async (provider) => {
                const update = await findUpdate(provider);
                return update
                    ? {
                          ...update,
                          provider,
                          isUpdating: updatingProviders.has(provider),
                          errorMessage: failures.get(provider) || '',
                      }
                    : undefined;
            }),
        );
        return updates.filter(check.isTruthy);
    }

    async function reportUpdates() {
        try {
            onChange(await list());
        } catch (error) {
            log.warning(`Could not report CLI update status. ${extractErrorMessage(error)}`);
        }
    }

    async function runUpdate({
        provider,
        cliUpdater,
    }: Readonly<{
        provider: AiProvider;
        cliUpdater: NonNullable<ProviderAdapter['cliUpdater']>;
    }>) {
        await reportUpdates();
        try {
            await cliUpdater.update();
            checks.delete(provider);
            await onUpdated(provider);
        } catch (error) {
            log.warning(
                `Updating the ${providerLabels[provider]} CLI failed: ${extractErrorMessage(error)}`,
            );
            failures.set(provider, extractErrorMessage(error));
        } finally {
            updatingProviders.delete(provider);
            await reportUpdates();
        }
    }

    return {
        list,
        /** Returns before the update finishes. Does nothing while the provider's CLI is updating. */
        startUpdate(provider: AiProvider) {
            const cliUpdater = providers[provider].cliUpdater;
            if (!cliUpdater) {
                throw new Error(`Agent Storm can't update the ${providerLabels[provider]} CLI.`);
            } else if (updatingProviders.has(provider)) {
                return;
            }
            updatingProviders.add(provider);
            failures.delete(provider);
            void runUpdate({
                provider,
                cliUpdater,
            });
        },
    };
}
