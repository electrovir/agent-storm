import {assert} from '@augment-vir/assert';
import {randomString} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {assertNoDefunctChildren} from 'agent-storm-util/src/defunct-processes.mock.js';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readSettingsFile} from './settings-file.js';

describe(readSettingsFile.name, () => {
    it('reads an edited TS file and a JSON file as they are now', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'settings-file-'));
        async function readContents({
            fileName,
            contents,
        }: Readonly<{fileName: string; contents: string}>) {
            await writeFile(join(folder, fileName), contents);
            return await readSettingsFile(join(folder, fileName));
        }
        try {
            assert.deepEquals(
                [
                    await readContents({
                        fileName: 'settings.ts',
                        contents: 'export default {theme: "first"};',
                    }),
                    await readContents({
                        fileName: 'settings.ts',
                        contents: 'export default {theme: "second"};',
                    }),
                    await readContents({
                        fileName: 'settings.json',
                        contents: '{"theme": "third"}',
                    }),
                ],
                [
                    {
                        theme: 'first',
                    },
                    {
                        theme: 'second',
                    },
                    {
                        theme: 'third',
                    },
                ],
            );
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
    it('retries a TS file whose import is missing once the import exists', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'settings-file-'));
        const settingsPath = join(folder, 'settings.ts');
        try {
            await writeFile(
                settingsPath,
                "import {theme} from './theme.js'; export default {theme};",
            );
            await assert.throws(readSettingsFile(settingsPath));
            await writeFile(join(folder, 'theme.js'), "export const theme = 'installed';");
            assert.deepEquals(await readSettingsFile(settingsPath), {
                theme: 'installed',
            });
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
    it('keeps a map that a TS file exports', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'settings-file-'));
        const settingsPath = join(folder, 'settings.ts');
        try {
            await writeFile(settingsPath, "export default {themes: new Map([['dark', 1]])};");
            assert.deepEquals(await readSettingsFile(settingsPath), {
                themes: new Map([
                    [
                        'dark',
                        1,
                    ],
                ]),
            });
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
    it('leaves no defunct process, whether a TS file loads or fails', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'settings-file-'));
        /** Tsx only starts esbuild for text it hasn't compiled before. */
        const uniqueText = `// ${randomString()}\n`;
        try {
            await writeFile(
                join(folder, 'loads.ts'),
                `${uniqueText}export default {theme: 'loaded'};`,
            );
            await writeFile(
                join(folder, 'fails.ts'),
                `${uniqueText}import {theme} from './missing.js'; export default {theme};`,
            );
            await readSettingsFile(join(folder, 'loads.ts'));
            await assert.throws(readSettingsFile(join(folder, 'fails.ts')));
            await assertNoDefunctChildren();
        } finally {
            await rm(folder, {
                force: true,
                recursive: true,
            });
        }
    });
});
