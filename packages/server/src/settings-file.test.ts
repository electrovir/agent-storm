import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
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
});
