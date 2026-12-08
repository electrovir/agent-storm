import {defineShape, type unknownShape} from 'object-shape-tester';

/** Any plain JSON-style object, whatever it holds. */
export const unknownObjectShape = defineShape<Record<string, ReturnType<typeof unknownShape>>>({});
