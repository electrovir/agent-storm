import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {parseVersionNumbers} from './codex-cli-updater.js';

describe(parseVersionNumbers.name, () => {
    it('reads a plain version and drops a prerelease suffix', () => {
        assert.deepEquals(
            [
                parseVersionNumbers('0.130.2'),
                parseVersionNumbers('0.131.0-alpha.1'),
            ],
            [
                [
                    0,
                    130,
                    2,
                ],
                [
                    0,
                    131,
                    0,
                ],
            ],
        );
    });
});
