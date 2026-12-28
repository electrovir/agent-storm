import {log} from '@augment-vir/common';
import {
    findCheckoutConfigPath,
    initConfigBaseName,
    ManualReviewError,
    ManualReviewErrorReason,
    type ManualReviewRulesConfig,
} from 'manual-review';

/**
 * Calls `run` with no `rulesConfig`, so it reads the PR's own. When that fails and the PR has no
 * init config, calls `run` again with an empty `rulesConfig`, so the PR is reviewed as if it had no
 * config. Such a PR's rules config is usually from before `manual-review` had init configs, which
 * its current version can't load.
 */
export async function runWithRulesConfigFallback<T>({
    reviewFolder,
    run,
}: Readonly<{
    /** Where the PR is checked out by the time its rules config is read. */
    reviewFolder: string;
    run: (rulesConfig: Readonly<ManualReviewRulesConfig> | undefined) => Promise<T>;
}>) {
    try {
        return await run(undefined);
    } catch (error) {
        /**
         * `manual-review` has no reason just for configs. Running again is still safe for a submit,
         * since it only throws `Usage` errors before it posts anything.
         */
        if (
            !(error instanceof ManualReviewError) ||
            error.reason !== ManualReviewErrorReason.Usage ||
            (await findCheckoutConfigPath({
                repoDir: reviewFolder,
                baseName: initConfigBaseName,
            }))
        ) {
            throw error;
        }
        log.warning(
            `Retrying the manual review in ${reviewFolder} without its rules config: ${error.message}`,
        );
        return await run({});
    }
}
