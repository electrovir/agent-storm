import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {isDrawerReleasedOpen} from './drawer-swipes.js';

describe(isDrawerReleasedOpen.name, () => {
    it('settles on the nearer side of halfway after a slow release', () => {
        assert.deepEquals(
            [
                isDrawerReleasedOpen({
                    visibleWidth: 260,
                    fullWidth: 400,
                    velocity: -0.1,
                }),
                isDrawerReleasedOpen({
                    visibleWidth: 140,
                    fullWidth: 400,
                    velocity: 0.1,
                }),
            ],
            [
                true,
                false,
            ],
        );
    });
    it('follows a fast flick even when it was let go past halfway the other way', () => {
        assert.deepEquals(
            [
                isDrawerReleasedOpen({
                    visibleWidth: 60,
                    fullWidth: 400,
                    velocity: 1,
                }),
                isDrawerReleasedOpen({
                    visibleWidth: 340,
                    fullWidth: 400,
                    velocity: -1,
                }),
            ],
            [
                true,
                false,
            ],
        );
    });
});
