import {wrapDefineElement} from 'element-vir';

/** Same as `defineElement`, but requires the `vir-` tag prefix the rest of Agent Storm uses. */
export const defineLandingElement = wrapDefineElement<`vir-${string}`>();
