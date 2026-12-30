import {createKeyedSingleFlight} from '@agent-storm/common';
import {defineAppElement, formatLocalTime, type HourCycle} from '@agent-storm/core/frontend';
import {type PlanLimits} from '@agent-storm/plugin-usage/src/usage-api.js';
import {check} from '@augment-vir/assert';
import {getEnumValues, mapEnumToObject} from '@augment-vir/common';
import {type AnyDuration, createFullDateInUserTimezone} from 'date-vir';
import {asyncProp, css, guard, html, keyed, listen, nothing} from 'element-vir';
import {tooltip, viraColorPalette, ViraRelativeTime, viraShadows, viraThemeByKeys} from 'vira';
import {AiProvider, type AuthMethod} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';
import {VirAiChatChipMenu} from './vir-ai-chat-chip-menu.element.js';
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
    [AiProvider.Antigravity]: {
        [PlanUsageRing.Outer]: 'gemini-5h',
        [PlanUsageRing.Inner]: 'gemini-weekly',
    },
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

const planLimitReads = createKeyedSingleFlight<string, PlanLimits>();
/**
 * Only mounted elements hear what makes a pending read stale, so the last to unmount drops them
 * all.
 */
let mountedPlanUsageCount = 0;

function readLimits({authMethodId}: Readonly<{authMethodId: string; readCount: number}>) {
    return planLimitReads.run(authMethodId, () => {
        return buildClient.call('readAuthPlanLimits', {
            authMethodId,
        });
    });
}

async function readHistory({authMethodId}: Readonly<{authMethodId: string; checkedAt: number}>) {
    return {
        authMethodId,
        points: (
            await buildClient.call('readAuthPlanLimitHistory', {
                authMethodId,
                since: Date.now() - historyAge.milliseconds,
            })
        ).points,
    };
}

/**
 * A nested donut of how much of a subscription plan's limits are used: the short window, such as
 * Claude's 5 hours, outside, and the weekly window inside. Hovering lists both with their resets,
 * and clicking opens their history and the plan's free resets. Shows nothing for a login without
 * plan limits, such as an API key.
 */
export const VirAiChatPlanUsage = defineAppElement<{
    provider: AiProvider;
    pickedMethod: Readonly<AuthMethod>;
    fallbackMethod: Readonly<AuthMethod> | undefined;
    hourCycle: HourCycle | undefined;
    /** Opens the details in a modal instead of a popover. */
    isMobile: boolean;
}>()({
    tagName: 'vir-ai-chat-plan-usage',
    state() {
        return {
            /** By auth method id. */
            planLoginLimits: {} as Readonly<Record<string, PlanLimits>>,
            pickedRead: asyncProp({
                updateCallback: readLimits,
            }),
            fallbackRead: asyncProp({
                updateCallback: readLimits,
            }),
            /** Read while the details are open, again for each new reading. */
            pickedHistory: asyncProp({
                updateCallback: readHistory,
            }),
            fallbackHistory: asyncProp({
                updateCallback: readHistory,
            }),
            /** Goes up to read a token's usage again. */
            readCount: 0,
            isOpen: false,
            removers: [] as ReadonlyArray<() => void | Promise<void>>,
        };
    },
    init({state, updateState}) {
        mountedPlanUsageCount++;
        const readTimer = setInterval(() => {
            updateState({
                readCount: state.readCount + 1,
            });
        }, tokenReadInterval.milliseconds);
        updateState({
            removers: [
                () => clearInterval(readTimer),
                buildClient.listen('authPlanLimitsChanged', ({authMethodId, planLimits}) => {
                    planLimitReads.discard(authMethodId);
                    updateState({
                        planLoginLimits: {
                            ...state.planLoginLimits,
                            [authMethodId]: planLimits,
                        },
                    });
                }),
                buildClient.listenToReconnect(() => {
                    planLimitReads.discardAll();
                    updateState({
                        readCount: state.readCount + 1,
                    });
                }),
            ],
        });
    },
    cleanup({state}) {
        if (--mountedPlanUsageCount === 0) {
            planLimitReads.discardAll();
        }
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
                max-height: min(640px, calc(100dvh - 32px));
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

            section {
                display: flex;
                flex-direction: column;
                gap: 12px;
                flex-shrink: 0;

                & + section {
                    padding-top: 12px;
                    border-top: 1px solid ${borderColor};
                }
            }

            .popover-heading {
                display: flex;
                align-items: baseline;
                flex-wrap: wrap;
                gap: 2px 8px;
                font-weight: 500;
                overflow-wrap: anywhere;

                & .tier {
                    width: 100%;
                }

                & .muted {
                    font-size: 12px;
                    font-weight: normal;
                    color: ${mutedColor};
                }
            }
        `;
    },
    render({inputs, state, updateState}) {
        const now = Date.now();

        function getPlan(method: Readonly<AuthMethod>) {
            const isFallback = method === inputs.fallbackMethod;
            const limitsRead = isFallback ? state.fallbackRead : state.pickedRead;
            limitsRead.update({
                authMethodId: method.id,
                readCount: state.readCount,
            });
            const reading = limitsRead.lastResolvedValue;
            const planLimits = [
                state.planLoginLimits[method.id],
                reading?.authMethodKey === method.id ? reading : undefined,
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
            const details = guard(
                [
                    planLimits,
                    inputs.provider,
                    inputs.hourCycle,
                ],
                () => {
                    return html`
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
                },
            );

            return {
                method,
                isFallback,
                isLoading: !planLimits && !limitsRead.isError(),
                planLimits,
                rings,
                details,
            };
        }

        function renderPlan({
            method,
            isFallback,
            isLoading,
            planLimits,
            rings,
            details,
        }: Readonly<ReturnType<typeof getPlan>>) {
            const historyRead = isFallback ? state.fallbackHistory : state.pickedHistory;
            if (planLimits && rings.length) {
                historyRead.update({
                    authMethodId: method.id,
                    checkedAt: planLimits.checkedAt,
                });
            }
            const historyReading = historyRead.lastResolvedValue;
            const history = historyReading?.authMethodId === method.id ? historyReading.points : [];
            return keyed(
                method.id,
                html`
                    <section>
                        <div class="popover-heading">
                            <div>
                                ${method.name}
                                ${isFallback
                                    ? html`
                                          <span class="muted">Fallback</span>
                                      `
                                    : nothing}
                            </div>
                            ${planLimits?.checkedAt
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
                            ${planLimits?.planName
                                ? html`
                                      <div class="tier muted">${planLimits.planName} plan</div>
                                  `
                                : nothing}
                        </div>
                        ${planLimits && rings.length
                            ? html`
                                  ${details}
                                  <${VirAiChatPlanUsageChart.assign({
                                      lines: rings.map(({ring, window}) => {
                                          return {
                                              label: window.label,
                                              color: ringColors[ring].default,
                                              points: history
                                                  .filter(
                                                      ({windowId}) => windowId === window.windowId,
                                                  )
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
                                      authMethodId: method.id,
                                      resetCreditCount: planLimits.resetCreditCount ?? undefined,
                                      resetCredits: planLimits.resetCredits || undefined,
                                      hourCycle: inputs.hourCycle,
                                  })}></${VirAiChatPlanResets}>
                              `
                            : html`
                                  <span>
                                      ${planLimits?.problem ||
                                      (isLoading ? 'Loading usage…' : 'Usage unavailable.')}
                                  </span>
                              `}
                    </section>
                `,
            );
        }

        const active = getPlan(inputs.fallbackMethod || inputs.pickedMethod);
        if (!active.rings.length) {
            return nothing;
        }
        /**
         * Lit's `html` makes HTML elements of the tags in a nested template, which an `svg` doesn't
         * draw, so each ring is written out rather than mapped.
         */
        const ringPercents = mapEnumToObject(PlanUsageRing, (ring) => {
            return active.rings.find((entry) => entry.ring === ring)?.usedPercent;
        });
        return html`
            <${VirAiChatChipMenu.assign({
                isMobile: inputs.isMobile,
                menuTitle: 'Plan usage',
            })}
                ${listen(VirAiChatChipMenu.events.openChange, (event) => {
                    updateState({
                        isOpen: event.detail,
                    });
                })}
            >
                <span
                    class="donut"
                    slot=${VirAiChatChipMenu.slotNames['vir-ai-chat-chip-menu-trigger']}
                    role="button"
                    aria-label=${active.rings
                        .map(({window, usedPercent}) => {
                            return `${window.label} ${Math.round(usedPercent)}% used`;
                        })
                        .join(', ')}
                    ${state.isOpen ? nothing : tooltip(active.details)}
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
                              slot=${VirAiChatChipMenu.slotNames['vir-ai-chat-chip-menu-menu']}
                              role="dialog"
                              aria-label="Plan usage"
                          >
                              ${inputs.fallbackMethod
                                  ? renderPlan(getPlan(inputs.pickedMethod))
                                  : nothing}
                              ${renderPlan(active)}
                          </div>
                      `
                    : nothing}
            </${VirAiChatChipMenu}>
        `;
    },
});
