import {defineAppElement, formatLocalTime, type HourCycle} from '@agent-storm/core/frontend';
import {type PlanLimits} from '@agent-storm/plugin-usage/src/usage-api.js';
import {usageClient} from '@agent-storm/plugin-usage/src/util/usage-client.js';
import {check} from '@augment-vir/assert';
import {getEnumValues, mapEnumToObject} from '@augment-vir/common';
import {type AnyDuration} from 'date-vir';
import {asyncProp, css, html, nothing} from 'element-vir';
import {tooltip, viraColorPalette, viraThemeByKeys} from 'vira';
import {AiProvider, providerLoginAuthMethodId, usageProviders} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';

enum PlanUsageRing {
    Outer = 'outer',
    Inner = 'inner',
}

/** The plan window each ring shows, by the provider's id for the window. */
const ringWindowIds: Readonly<Record<AiProvider, Readonly<Record<PlanUsageRing, string>>>> = {
    [AiProvider.Claude]: {
        [PlanUsageRing.Outer]: 'five_hour',
        [PlanUsageRing.Inner]: 'seven_day',
    },
    [AiProvider.Codex]: {
        [PlanUsageRing.Outer]: 'primary',
        [PlanUsageRing.Inner]: 'secondary',
    },
};

/** In the donut's 20 by 20 view box. */
const ringRadii = {
    [PlanUsageRing.Outer]: 8.5,
    [PlanUsageRing.Inner]: 4.5,
} as const satisfies Readonly<Record<PlanUsageRing, number>>;

const tokenReadInterval = {
    milliseconds: 300_000,
} as const satisfies AnyDuration;

/**
 * A nested donut of how much of a subscription plan's limits are used: the short window, such as
 * Claude's 5 hours, outside, and the weekly window inside. Hovering lists both with their resets.
 * Shows nothing for a login without plan limits, such as an API key.
 */
export const VirAiChatPlanUsage = defineAppElement<{
    provider: AiProvider;
    /** `providerLoginAuthMethodId`, or a saved Claude plan token's id. */
    authMethodId: string;
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-ai-chat-plan-usage',
    state() {
        return {
            /** The provider logins' plan limits, from the Usage plugin. */
            providerPlanLimits: [] as ReadonlyArray<PlanLimits>,
            /** By auth method id. */
            tokenPlanLimits: {} as Readonly<Record<string, PlanLimits>>,
            tokenRead: asyncProp({
                async updateCallback({
                    authMethodId,
                }: Readonly<{authMethodId: string; readCount: number}>) {
                    return {
                        authMethodId,
                        planLimits: await buildClient.call('readAuthPlanLimits', {
                            authMethodId,
                        }),
                    };
                },
            }),
            /** Goes up to read a token's usage again. */
            readCount: 0,
            removers: [] as ReadonlyArray<() => void | Promise<void>>,
        };
    },
    init({state, updateState}) {
        async function loadProviderPlanLimits() {
            try {
                updateState({
                    providerPlanLimits: (await usageClient.call('readPlanLimits', {})).planLimits,
                });
            } catch {
                /** The Usage plugin is off, so there are no provider plan limits to show. */
            }
        }
        void loadProviderPlanLimits();
        const readTimer = setInterval(() => {
            updateState({
                readCount: state.readCount + 1,
            });
        }, tokenReadInterval.milliseconds);
        updateState({
            removers: [
                () => clearInterval(readTimer),
                usageClient.listen('planLimitsChanged', ({planLimits}) => {
                    updateState({
                        providerPlanLimits: planLimits,
                    });
                }),
                usageClient.listenToReconnect(() => {
                    void loadProviderPlanLimits();
                }),
                buildClient.listen('authPlanLimitsChanged', ({authMethodId, planLimits}) => {
                    updateState({
                        tokenPlanLimits: {
                            ...state.tokenPlanLimits,
                            [authMethodId]: planLimits,
                        },
                    });
                }),
                buildClient.listenToReconnect(() => {
                    updateState({
                        readCount: state.readCount + 1,
                    });
                }),
            ],
        });
    },
    cleanup({state}) {
        void Promise.all(state.removers.map(async (remove) => await remove()));
    },
    styles() {
        const outerColor = viraColorPalette['vira-blue-500'].value;
        const innerColor = viraColorPalette['vira-pink-600'].value;

        return css`
            :host {
                display: flex;
            }

            .donut {
                display: flex;
                align-items: center;
                height: 28px;
                padding: 0 4px;
            }

            svg {
                display: block;
                width: 20px;
                height: 20px;
                opacity: 0.55;
            }

            circle {
                fill: none;
                stroke-width: 2.5;

                &.track {
                    stroke: ${viraThemeByKeys.grey.foreground.decoration.foreground.value};

                    &.missing {
                        display: none;
                    }
                }

                &.outer {
                    stroke: ${outerColor};
                }

                &.inner {
                    stroke: ${innerColor};
                }
            }

            .details {
                display: grid;
                grid-template-columns: auto auto auto auto;
                align-items: center;
                column-gap: 8px;
                row-gap: 4px;
                font-size: 13px;
                white-space: nowrap;

                & .swatch {
                    width: 8px;
                    height: 8px;
                    border-radius: 50%;

                    &.outer {
                        background-color: ${outerColor};
                    }

                    &.inner {
                        background-color: ${innerColor};
                    }
                }

                & .percent {
                    text-align: right;
                    font-variant-numeric: tabular-nums;
                }

                & .muted,
                & .problem {
                    color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
                }

                & .problem {
                    grid-column: 1 / -1;
                    max-width: 280px;
                    white-space: normal;
                }
            }
        `;
    },
    render({inputs, state}) {
        const isProviderLogin = inputs.authMethodId === providerLoginAuthMethodId;
        if (!isProviderLogin) {
            state.tokenRead.update({
                authMethodId: inputs.authMethodId,
                readCount: state.readCount,
            });
        }
        const planLimits = isProviderLogin
            ? state.providerPlanLimits.find(
                  ({provider}) => provider === usageProviders[inputs.provider],
              )
            : [
                  state.tokenPlanLimits[inputs.authMethodId],
                  state.tokenRead.isResolved() &&
                  state.tokenRead.value.authMethodId === inputs.authMethodId
                      ? state.tokenRead.value.planLimits
                      : undefined,
              ]
                  .filter(check.isDefined)
                  .toSorted((first, second) => second.checkedAt - first.checkedAt)[0];
        const rings = getEnumValues(PlanUsageRing).flatMap((ring) => {
            const window = planLimits?.windows.find(
                ({windowId}) => windowId === ringWindowIds[inputs.provider][ring],
            );
            return window
                ? [
                      {
                          ring,
                          window,
                          usedPercent: Math.min(100, Math.max(0, window.usedPercent)),
                      },
                  ]
                : [];
        });
        if (!rings.length) {
            return nothing;
        }
        /**
         * Lit's `html` makes HTML elements of the tags in a nested template, which an `svg` doesn't
         * draw, so each ring is written out rather than mapped.
         */
        const ringPercents = mapEnumToObject(PlanUsageRing, (ring) => {
            return rings.find((entry) => entry.ring === ring)?.usedPercent;
        });

        const details = html`
            <div class="details">
                ${rings.map(({ring, window, usedPercent}) => {
                    return html`
                        <span class="swatch ${ring}"></span>
                        <span>${window.label}</span>
                        <span class="percent">${Math.round(usedPercent)}% used</span>
                        <span class="muted">
                            ${window.resetsAt
                                ? `resets ${formatLocalTime(window.resetsAt, {
                                      weekday: 'short',
                                      hour: 'numeric',
                                      minute: '2-digit',
                                      hourCycle: inputs.hourCycle,
                                  })}`
                                : ''}
                        </span>
                    `;
                })}
                ${planLimits?.problem
                    ? html`
                          <span class="problem">
                              The latest check failed, so these are older numbers:
                              ${planLimits.problem}
                          </span>
                      `
                    : nothing}
            </div>
        `;

        return html`
            <span
                class="donut"
                role="img"
                aria-label=${rings
                    .map(({window, usedPercent}) => {
                        return `${window.label} ${Math.round(usedPercent)}% used`;
                    })
                    .join(', ')}
                ${tooltip(details)}
            >
                <svg viewBox="0 0 20 20" aria-hidden="true">
                    <circle
                        class="track ${ringPercents[PlanUsageRing.Outer] == undefined
                            ? 'missing'
                            : ''}"
                        cx="10"
                        cy="10"
                        r=${ringRadii[PlanUsageRing.Outer]}
                    ></circle>
                    <circle
                        class="outer"
                        cx="10"
                        cy="10"
                        r=${ringRadii[PlanUsageRing.Outer]}
                        pathLength="100"
                        stroke-dasharray="${ringPercents[PlanUsageRing.Outer] ?? 0} 100"
                        transform="rotate(-90 10 10)"
                    ></circle>
                    <circle
                        class="track ${ringPercents[PlanUsageRing.Inner] == undefined
                            ? 'missing'
                            : ''}"
                        cx="10"
                        cy="10"
                        r=${ringRadii[PlanUsageRing.Inner]}
                    ></circle>
                    <circle
                        class="inner"
                        cx="10"
                        cy="10"
                        r=${ringRadii[PlanUsageRing.Inner]}
                        pathLength="100"
                        stroke-dasharray="${ringPercents[PlanUsageRing.Inner] ?? 0} 100"
                        transform="rotate(-90 10 10)"
                    ></circle>
                </svg>
            </span>
        `;
    },
});
