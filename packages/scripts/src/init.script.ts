import {monorepoRoot, nodePtyPrebuildsDir} from '@agent-storm/server/src/file-paths.js';
import {makeSpawnHelpersExecutable} from 'agent-storm';
import {resolve} from 'node:path';
import {generateBuiltInPluginPrismaClients, generatePrismaClient} from './prisma-clients.js';

await Promise.all([
    makeSpawnHelpersExecutable(nodePtyPrebuildsDir),
    (async () => {
        /**
         * The users database's client goes first: on a fresh install, each `prisma generate`
         * downloads Prisma's engines into the one shared `node_modules/@prisma/engines`, and
         * Windows fails a download that replaces an engine another one has open (`EPERM`).
         */
        await generatePrismaClient(resolve(monorepoRoot, 'packages', 'common'));
        await generateBuiltInPluginPrismaClients();
    })(),
]);
