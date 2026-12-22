import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {loadRulesConfig} from 'manual-review';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runWithRulesConfigFallback} from './rules-config-fallback.js';

/** Loads the rules config of a PR that has `configFiles` in its `configs` folder. */
async function loadWithFallback(configFiles: Readonly<Record<string, string>>) {
    const reviewFolder = await mkdtemp(join(tmpdir(), 'agent-storm-rules-config-fallback-'));
    try {
        await mkdir(join(reviewFolder, 'configs'));
        await Promise.all(
            getObjectTypedEntries(configFiles).map(
                async ([
                    fileName,
                    contents,
                ]) => {
                    await writeFile(join(reviewFolder, 'configs', fileName), contents);
                },
            ),
        );
        return await runWithRulesConfigFallback({
            reviewFolder,
            async run(rulesConfig) {
                return await loadRulesConfig({
                    repoDir: reviewFolder,
                    initConfigPath: undefined,
                    rulesConfig,
                });
            },
        });
    } finally {
        await rm(reviewFolder, {
            recursive: true,
            force: true,
        });
    }
}

const outdatedRulesConfig = {
    'manual-review.config.mjs':
        "export default {setupCommand: 'npm ci', alwaysReview: ['schema.prisma']};\n",
};

describe(runWithRulesConfigFallback.name, () => {
    it('ignores a rules config that fails to load when there is no init config', async () => {
        assert.deepEquals((await loadWithFallback(outdatedRulesConfig)).alwaysReview, []);
    });

    it('fails when the rules config fails to load beside an init config', async () => {
        await assert.throws(
            loadWithFallback({
                ...outdatedRulesConfig,
                'manual-review-init.config.json': '{}\n',
            }),
            {
                matchMessage: 'Invalid rules config',
            },
        );
    });

    it('uses a rules config that loads without an init config', async () => {
        assert.deepEquals(
            (
                await loadWithFallback({
                    'manual-review.config.mjs':
                        "export default {alwaysReview: ['schema.prisma']};\n",
                })
            ).alwaysReview,
            [
                'schema.prisma',
            ],
        );
    });
});
