import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {defaultFileIcon, fileIconsByExtension, fileIconsByName} from './file-icon-map.generated.js';
import {toFileIconUrl} from './file-icon.js';

function iconUrl(icon: string | undefined) {
    return `/file-icons/${icon}`;
}

describe(toFileIconUrl.name, () => {
    it('prefers a full file name match, ignoring case and directories', () => {
        assert.strictEquals(
            toFileIconUrl('some/nested/Package.json'),
            iconUrl(fileIconsByName['package.json']),
        );
    });

    it('prefers the longest matching extension suffix', () => {
        assert.deepEquals(
            [
                toFileIconUrl('src/my-thing.element.ts'),
                toFileIconUrl('src/my-thing.test.ts'),
                toFileIconUrl('src/my-thing.ts'),
            ],
            [
                iconUrl(fileIconsByExtension['element.ts']),
                iconUrl(fileIconsByExtension['test.ts']),
                iconUrl(fileIconsByExtension['ts']),
            ],
        );
    });

    it('falls back to the default icon for unknown names and extensions', () => {
        assert.deepEquals(
            [
                toFileIconUrl('folder.with.dots/no-extension'),
                toFileIconUrl('.unknown-dotfile-name'),
                toFileIconUrl('file.unknown-extension'),
            ],
            [
                iconUrl(defaultFileIcon),
                iconUrl(defaultFileIcon),
                iconUrl(defaultFileIcon),
            ],
        );
    });

    it('uses the default for inherited file names and extensions', () => {
        const paths = [
            'src/constructor',
            'src/__proto__',
            'report.constructor',
            'report.__proto__',
        ];
        assert.deepEquals(
            paths.map(toFileIconUrl),
            paths.map(() => iconUrl(defaultFileIcon)),
        );
    });
});
