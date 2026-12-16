import {
    extractErrorMessage,
    log,
    PromiseQueue,
    wrapInTry,
    type SelectFrom,
} from '@augment-vir/common';
import {writeFileAtomically} from 'agent-storm-util';
import {convertDuration} from 'date-vir';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {defineShape, parseJsonWithShape} from 'object-shape-tester';
import {speedTierProblemShape, type SpeedTierProblem} from '../build-api.js';
import {type SpeedTierCheck} from './providers/provider-session.js';

const storedSpeedTierProblemsShape = defineShape({
    speedTierProblems: [
        speedTierProblemShape,
    ],
});

function matchesTier(
    tier: Readonly<
        SelectFrom<SpeedTierProblem, {provider: true; authMethodId: true; speedTier: true}>
    >,
) {
    return (problem: Readonly<SpeedTierProblem>) => {
        return (
            problem.provider === tier.provider &&
            problem.authMethodId === tier.authMethodId &&
            problem.speedTier === tier.speedTier
        );
    };
}

/**
 * Each auth method's refused speed tiers, kept in `dataDir`, so a later thread on the same account
 * shows the refusal without paying for another check.
 */
export async function openSpeedTierProblemStore(dataDir: string) {
    const filePath = join(dataDir, 'speed-tier-problems.json');
    /** A missing or unreadable file only costs a check the next time a tier is picked. */
    const contents = await readFile(filePath, 'utf8').catch(() => '');
    /** Replaced, never mutated, on each change. */
    const current = {
        problems:
            wrapInTry(() => parseJsonWithShape(contents, storedSpeedTierProblemsShape), {
                fallbackValue: undefined,
            })?.speedTierProblems || [],
    };
    /** Writes are queued so an older write can't land after a newer one. */
    const pendingWrites = new PromiseQueue();

    function listUnexpired() {
        const now = Date.now();
        return current.problems.filter(({expiresAt}) => expiresAt > now);
    }

    async function save(problems: ReadonlyArray<SpeedTierProblem>) {
        current.problems = [
            ...problems,
        ];
        await pendingWrites.add(async () => {
            try {
                await writeFileAtomically({
                    path: filePath,
                    contents: JSON.stringify({
                        speedTierProblems: current.problems,
                    } satisfies typeof storedSpeedTierProblemsShape.runtimeType),
                });
            } catch (error) {
                log.warning(`Saving speed tier problems failed: ${extractErrorMessage(error)}`);
            }
        });
    }

    return {
        list: listUnexpired,
        /**
         * Saves a lasting problem, forgets a saved one once the tier works, and leaves a saved one
         * alone for a problem that clears on its own. Resolves to whether anything changed.
         */
        async record({
            check,
            ...tier
        }: Readonly<
            SelectFrom<SpeedTierProblem, {provider: true; authMethodId: true; speedTier: true}> & {
                check: SpeedTierCheck;
            }
        >) {
            const problems = listUnexpired();
            const matches = matchesTier(tier);
            const saved = problems.find(matches);
            if (check.problem ? !check.isLasting || saved?.problem === check.problem : !saved) {
                return false;
            }
            const others = problems.filter((problem) => !matches(problem));
            await save(
                check.problem
                    ? [
                          ...others,
                          {
                              ...tier,
                              problem: check.problem,
                              expiresAt:
                                  Date.now() +
                                  convertDuration(
                                      {
                                          days: 1,
                                      },
                                      {
                                          milliseconds: true,
                                      },
                                  ).milliseconds,
                          },
                      ]
                    : others,
            );
            return true;
        },
        /**
         * For a deleted auth method, or one whose secret was replaced, which may be another
         * account.
         */
        async forgetAuthMethod(authMethodId: string) {
            const problems = listUnexpired();
            if (!problems.some((problem) => problem.authMethodId === authMethodId)) {
                return false;
            }
            await save(problems.filter((problem) => problem.authMethodId !== authMethodId));
            return true;
        },
    };
}

export type SpeedTierProblemStore = Awaited<ReturnType<typeof openSpeedTierProblemStore>>;
