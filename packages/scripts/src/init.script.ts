import {monorepoRoot, nodePtyPrebuildsDir} from '@agent-storm/server/src/file-paths.js';
import {makeSpawnHelpersExecutable} from 'agent-storm';
import {resolve} from 'node:path';
import {generateBuiltInPluginPrismaClients, generatePrismaClient} from './built-in-plugin-build.js';

await Promise.all([
    makeSpawnHelpersExecutable(nodePtyPrebuildsDir),
    generateBuiltInPluginPrismaClients(),
    /** The users database's client. */
    generatePrismaClient(resolve(monorepoRoot, 'packages', 'common')),
]);
