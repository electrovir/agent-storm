import {baseNcuConfig} from '@virmator/deps/configs/ncu.config.base.js';
import {RunOptions} from 'npm-check-updates';

export const ncuConfig: RunOptions = {
    ...baseNcuConfig,
    // exclude these
    reject: [
        ...baseNcuConfig.reject,
        /** `@prisma/client` and `prisma-vir` have no 8.x release to match. */
        'prisma',
    ],
    // include only these
    filter: [],
};
