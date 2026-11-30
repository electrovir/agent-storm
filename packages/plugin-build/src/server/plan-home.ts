import {isAbsolute, relative} from 'node:path';

/**
 * Throws unless `planHome` is a folder inside `plansDir`, never `plansDir` itself. Guards the
 * recursive delete of a plan login's folder against a hand-edited secret that names another.
 */
export function assertInPlanHomes({
    plansDir,
    planHome,
    providerLabel,
}: Readonly<{
    plansDir: string;
    planHome: string;
    providerLabel: string;
}>) {
    const pathInPlans = relative(plansDir, planHome);
    if (!pathInPlans || pathInPlans.startsWith('..') || isAbsolute(pathInPlans)) {
        throw new Error(
            `Not deleting '${planHome}', which isn't a ${providerLabel} plan login's folder.`,
        );
    }
}
