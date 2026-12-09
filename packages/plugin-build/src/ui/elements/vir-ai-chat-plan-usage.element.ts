import {defineAppElement, formatLocalTime, type HourCycle} from '@agent-storm/core/frontend';
import {type PlanLimits} from '@agent-storm/plugin-usage/src/usage-api.js';
import {check} from '@augment-vir/assert';
import {getEnumValues, mapEnumToObject} from '@augment-vir/common';
import {type AnyDuration, createFullDateInUserTimezone} from 'date-vir';
import {asyncProp, css, html, listen, nothing} from 'element-vir';
import {
    PopoverAnchor,
    PopoverTrigger,
    tooltip,
    viraColorPalette,
    ViraPopoverTrigger,
    ViraRelativeTime,
    viraShadows,
    viraThemeByKeys,
} from 'vira';
import {AiProvider} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';
import {VirAiChatPlanResets} from './vir-ai-chat-plan-resets.element.js';
import {VirAiChatPlanUsageChart} from './vir-ai-chat-plan-usage-chart.element.js';

enum PlanUsageRing {
    Outer = 'outer',
    Inner = 'inner',
}

/**
 * The plan window each ring shows, by the provider's id for the window. Unset for a provider that
 * reports no plan usage.
 */
const ringWindowIds: Readonly<
    Record<AiProvider, Readonly<Record<PlanUsageRing, string>> | undefined>
> = {
    [AiProvider.Claude]: {
        [PlanUsageRing.Outer]: 'five_hour',
        [PlanUsageRing.Inner]: 'seven_day',
    },
    [AiProvider.Codex]: {
        [PlanUsageRing.Outer]: 'primary',
        [PlanUsageRing.Inner]: 'secondary',
    },
    [AiProvider.Antigravity]: undefined,
    [AiProvider.Custom]: undefined,
};

/** Each ring's color, which its window also has in the details' swatches and chart. */
const ringColors = {
    [PlanUsageRing.Outer]: viraColorPalette['vira-blue-500'],
    [PlanUsageRing.Inner]: viraColorPalette['vira-pink-600'],
} as const;

/** In the donut's 20 by 20 view box. */
const ringRadii = {
    [PlanUsageRing.Outer]: 8.5,
    [PlanUsageRing.Inner]: 4.5,
} as const satisfies Readonly<Record<PlanUsageRing, number>>;

const tokenReadInterval = {
    milliseconds: 300_000,
} as const satisfies AnyDuration;

/** How far back the details' chart goes. */
const historyAge = {
    milliseconds: 604_800_000,
} as const satisfies AnyDuration;

/**
 * A nested donut of how much of a subscription plan's limits are used: the short window, such as
 * Claude's 5 hours, outside, and the weekly window inside. Hovering lists both with their resets,
 * and clicking opens their history and the plan's free resets. Shows nothing for a login without
 * plan limits, such as an API key.
 */
export const VirAiChatPlanUsage = defineAppElement<{
    provider: AiProvider;
    /** A saved plan login's id. */
    authMethodId: string;
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-ai-chat-plan-usage',
    state() {
        return {
            /** By auth method id. */
            planLoginLimits: {} as Readonly<Record<string, PlanLimits>>,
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
            /** Read while the details are open, again for each new reading. */
            history: asyncProp({
                async updateCallback({
                    authMethodId,
                }: Readonly<{authMethodId: string; checkedAt: number}>) {
                    return {
                        authMethodId,
                        points: (
                            await buildClient.call('readAuthPlanLimitHistory', {
                                authMethodId,
                                since: Date.now() - historyAge.milliseconds,
                            })
                        ).points,
                    };
                },
            }),
            /** Goes up to read a token's usage again. */
            readCount: 0,
            isOpen: false,
            removers: [] as ReadonlyArray<() => void | Promise<void>>,
        };
    },
    init({state, updateState}) {
        const readTimer = setInterval(() => {
            updateState({
                readCount: state.readCount + 1,
            });
        }, tokenReadInterval.milliseconds);
        updateState({
            removers: [
                () => clearInterval(readTimer),
                buildClient.listen('authPlanLimitsChanged', ({authMethodId, planLimits}) => {
                    updateState({
                        planLoginLimits: {
                            ...state.planLoginLimits,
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
        const mutedColor = viraThemeByKeys.grey.foreground['non-body'].foreground.value;
        const borderColor = viraThemeByKeys.grey.foreground.decoration.foreground.value;

        return css`
            :host {
                display: flex;
            }

            .donut {
                display: flex;
                align-items: center;
                height: 28px;
                padding: 0 4px;
                cursor: pointer;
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
                    stroke: ${borderColor};

                    &.missing {
                        display: none;
                    }
                }

                &.outer {
                    stroke: ${ringColors[PlanUsageRing.Outer].value};
                }

                &.inner {
                    stroke: ${ringColors[PlanUsageRing.Inner].value};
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
                        background-color: ${ringColors[PlanUsageRing.Outer].value};
                    }

                    &.inner {
                        background-color: ${ringColors[PlanUsageRing.Inner].value};
                    }
                }

                & .percent {
                    text-align: right;
                    font-variant-numeric: tabular-nums;
                }

                & .muted,
                & .problem {
                    color: ${mutedColor};
                }

                & .problem {
                    grid-column: 1 / -1;
                    max-width: 280px;
                    white-space: normal;
                }
            }

            .popover {
                display: flex;
                flex-direction: column;
                gap: 12px;
                width: 320px;
                max-width: calc(100vw - 32px);
                max-height: 480px;
                overflow-y: auto;
                box-sizing: border-box;
                padding: 12px;
                border-radius: 8px;
                border: 1px solid ${borderColor};
                background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
                ${viraShadows.menuShadow}

                & .details {
                    justify-content: start;
                }
            }

            .popover-heading {
                display: flex;
                align-items: baseline;
                gap: 8px;
                font-weight: 500;

                & .muted {
                    font-size: 12px;
                    font-weight: normal;
                    color: ${mutedColor};
                }
            }
        `;
    },
    render({inputs, state, updateState}) {
        state.tokenRead.update({
            authMethodId: inputs.authMethodId,
            readCount: state.readCount,
        });
        const tokenReading = state.tokenRead.lastResolvedValue;
        const planLimits = [
            state.planLoginLimits[inputs.authMethodId],
            tokenReading?.authMethodId === inputs.authMethodId
                ? tokenReading.planLimits
                : undefined,
        ]
            .filter(check.isDefined)
            .toSorted((first, second) => second.checkedAt - first.checkedAt)[0];
        const rings = getEnumValues(PlanUsageRing).flatMap((ring) => {
            const window = planLimits?.windows.find(
                ({windowId}) => windowId === ringWindowIds[inputs.provider]?.[ring],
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
        if (!planLimits || !rings.length) {
            return nothing;
        }
        if (state.isOpen) {
            state.history.update({
                authMethodId: inputs.authMethodId,
                checkedAt: planLimits.checkedAt,
            });
        }
        /**
         * Lit's `html` makes HTML elements of the tags in a nested template, which an `svg` doesn't
         * draw, so each ring is written out rather than mapped.
         */
        const ringPercents = mapEnumToObject(PlanUsageRing, (ring) => {
            return rings.find((entry) => entry.ring === ring)?.usedPercent;
        });
        const historyReading = state.history.lastResolvedValue;
        const history =
            historyReading?.authMethodId === inputs.authMethodId ? historyReading.points : [];
        const now = Date.now();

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
                ${planLimits.problem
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
            <${ViraPopoverTrigger.assign({
                trigger: PopoverTrigger.Click,
                popoverAnchor: PopoverAnchor.Left,
                keepOpenAfterInteraction: true,
                popoverOffset: {
                    vertical: 4,
                },
            })}
                ${listen(ViraPopoverTrigger.events.openChange, (event) => {
                    updateState({
                        isOpen: event.detail,
                    });
                })}
            >
                <span
                    class="donut"
                    slot=${ViraPopoverTrigger.slotNames['vira-popover-trigger-trigger']}
                    role="button"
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
                ${state.isOpen
                    ? html`
                          <div
                              class="popover"
                              slot=${ViraPopoverTrigger.slotNames['vira-popover-trigger-popover']}
                              role="dialog"
                              aria-label="Plan usage"
                          >
                              <div class="popover-heading">
                                  ${planLimits.planName
                                      ? `${planLimits.planName} plan`
                                      : 'Plan usage'}
                                  ${planLimits.checkedAt
                                      ? html`
                                            <span class="muted">
                                                checked
                                                <${ViraRelativeTime.assign({
                                                    time: createFullDateInUserTimezone(
                                                        planLimits.checkedAt,
                                                    ),
                                                })}></${ViraRelativeTime}>
                                            </span>
                                        `
                                      : nothing}
                              </div>
                              ${details}
                              <${VirAiChatPlanUsageChart.assign({
                                  lines: rings.map(({ring, window}) => {
                                      return {
                                          label: window.label,
                                          color: ringColors[ring].default,
                                          points: history
                                              .filter(({windowId}) => windowId === window.windowId)
                                              .map((point) => {
                                                  return {
                                                      at: point.recordedAt,
                                                      percent: point.usedPercent,
                                                  };
                                              }),
                                      };
                                  }),
                                  startAt: now - historyAge.milliseconds,
                                  endAt: now,
                                  hourCycle: inputs.hourCycle,
                              })}></${VirAiChatPlanUsageChart}>
                              <${VirAiChatPlanResets.assign({
                                  authMethodId: inputs.authMethodId,
                                  resetCreditCount: planLimits.resetCreditCount ?? undefined,
                                  resetCredits: planLimits.resetCredits ?? undefined,
                                  hourCycle: inputs.hourCycle,
                              })}></${VirAiChatPlanResets}>
                          </div>
                      `
                    : nothing}
            </${ViraPopoverTrigger}>
        `;
    },
});
