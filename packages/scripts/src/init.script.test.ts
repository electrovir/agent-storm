import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {build} from 'esbuild';
import {resolve, sep} from 'node:path';

const resolvingMarker = Symbol.for('agent-storm-init-import-graph-resolving');

describe('init.script', () => {
    it('imports no generated code, since init is what generates it', async () => {
        const result = await build({
            entryPoints: [
                resolve(import.meta.dirname, 'init.script.ts'),
            ],
            bundle: true,
            write: false,
            metafile: true,
            platform: 'node',
            format: 'esm',
            logLevel: 'silent',
            plugins: [
                {
                    name: 'external-dependencies',
                    setup(pluginBuild) {
                        /**
                         * Follows workspace packages into their sources but stops at real
                         * dependencies.
                         */
                        pluginBuild.onResolve(
                            {
                                filter: /^[^./]/,
                            },
                            async ({path, kind, importer, resolveDir, pluginData}) => {
                                if (pluginData === resolvingMarker) {
                                    return undefined;
                                }
                                const resolved = await pluginBuild.resolve(path, {
                                    kind,
                                    importer,
                                    resolveDir,
                                    pluginData: resolvingMarker,
                                });
                                return resolved.path.split(sep).includes('node_modules')
                                    ? {
                                          path,
                                          external: true,
                                      }
                                    : resolved;
                            },
                        );
                    },
                },
            ],
        });

        assert.deepEquals(
            Object.keys(result.metafile.inputs).filter((input) => {
                return input.split('/').includes('generated');
            }),
            [],
        );
    });
});
