import {LinearPriority} from '../linear-api.js';

/** Each priority's name, and its rank when grouping by priority: urgent first, none last. */
export const priorityDetails: Readonly<
    Record<
        LinearPriority,
        Readonly<{
            label: string;
            rank: number;
        }>
    >
> = {
    [LinearPriority.Urgent]: {
        label: 'Urgent',
        rank: 0,
    },
    [LinearPriority.High]: {
        label: 'High',
        rank: 1,
    },
    [LinearPriority.Medium]: {
        label: 'Medium',
        rank: 2,
    },
    [LinearPriority.Low]: {
        label: 'Low',
        rank: 3,
    },
    [LinearPriority.None]: {
        label: 'No priority',
        rank: 4,
    },
};
