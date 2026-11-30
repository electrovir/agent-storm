import {monorepoRoot} from '@agent-storm/server/src/file-paths.js';
import {runShellCommand} from '@augment-vir/node';
import {builtInPlugins} from 'agent-storm';
import {stat} from 'node:fs/promises';
import {resolve} from 'node:path';

export function findPluginPackageDir(pluginId: string) {
    return resolve(monorepoRoot, 'packages', `plugin-${pluginId}`);
}

/**
 * Generates the Prisma client of a package with a `prisma/schema.prisma`, which its server code
 * imports. The generated client isn't committed.
 */
export async function generatePrismaClient(packageDir: string) {
    if (await stat(resolve(packageDir, 'prisma', 'schema.prisma')).catch(() => undefined)) {
        await runShellCommand('npx prisma generate --config configs/prisma.config.ts', {
            cwd: packageDir,
            rejectOnError: true,
        });
    }
}

/** Generates the Prisma client of every built-in plugin that has a Prisma schema. */
export async function generateBuiltInPluginPrismaClients() {
    await Promise.all(
        builtInPlugins.map(async (plugin) => {
            await generatePrismaClient(findPluginPackageDir(plugin.id));
        }),
    );
}
