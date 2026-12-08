import {
    defineAppElement,
    formatLocalTime,
    isAdminLoggedIn,
    type HourCycle,
} from '@agent-storm/core/frontend';
import {
    PlanResetCreditStatus,
    type PlanResetCredit,
} from '@agent-storm/plugin-usage/src/usage-api.js';
import {extractErrorMessage} from '@augment-vir/common';
import {createFullDateInUserTimezone} from 'date-vir';
import {css, html, listen, nothing} from 'element-vir';
import {
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraRelativeTime,
    ViraSize,
    viraThemeByKeys,
} from 'vira';
import {PlanResetOutcome} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';

const outcomeMessages: Readonly<Record<PlanResetOutcome, string>> = {
    [PlanResetOutcome.Reset]: 'The plan limits were reset.',
    [PlanResetOutcome.NothingToReset]: 'None of the plan limits were used, so nothing was reset.',
    [PlanResetOutcome.NoCredit]: "The plan doesn't have that reset anymore.",
    [PlanResetOutcome.AlreadyRedeemed]: 'That reset was already used.',
};

const statusButtonTexts: Readonly<Record<PlanResetCreditStatus, string>> = {
    [PlanResetCreditStatus.Available]: 'Use reset',
    [PlanResetCreditStatus.Redeeming]: 'Resetting…',
    [PlanResetCreditStatus.Redeemed]: 'Used',
    [PlanResetCreditStatus.Unknown]: 'Use reset',
};

/**
 * A saved plan login's free resets of its plan limits, each with a button to use it, which asks to
 * confirm first since a used reset is gone.
 */
export const VirAiChatPlanResets = defineAppElement<{
    authMethodId: string;
    resetCreditCount: number | undefined;
    resetCredits: ReadonlyArray<Readonly<PlanResetCredit>> | undefined;
    hourCycle: HourCycle | undefined;
}>()({
    tagName: 'vir-ai-chat-plan-resets',
    state() {
        return {
            confirmingCreditId: undefined as string | undefined,
            redeemingCreditId: undefined as string | undefined,
            /** How the latest use of a reset went. */
            result: undefined as
                | Readonly<{
                      message: string;
                      isFailure: boolean;
                  }>
                | undefined,
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            gap: 8px;
            font-size: 13px;
        }

        .heading {
            display: flex;
            align-items: baseline;
            gap: 8px;
            font-weight: 500;
        }

        .muted {
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
            font-size: 12px;
            font-weight: normal;
        }

        .failure {
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
        }

        .credit {
            display: flex;
            align-items: center;
            gap: 8px;
        }

        .credit-text {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            gap: 2px;
            min-width: 0;
        }

        .buttons {
            display: flex;
            gap: 4px;
            flex-shrink: 0;
        }
    `,
    render({inputs, state, updateState}) {
        if (inputs.resetCreditCount == undefined && !inputs.resetCredits) {
            return nothing;
        }
        const isAdmin = isAdminLoggedIn();

        function canRedeem(credit: Readonly<PlanResetCredit>) {
            return credit.status === PlanResetCreditStatus.Available && !state.redeemingCreditId;
        }

        async function redeem(creditId: string) {
            updateState({
                confirmingCreditId: undefined,
                redeemingCreditId: creditId,
                result: undefined,
            });
            try {
                const {outcome} = await buildClient.call('redeemAuthPlanResetCredit', {
                    authMethodId: inputs.authMethodId,
                    creditId,
                });
                updateState({
                    result: {
                        message: outcomeMessages[outcome],
                        isFailure: outcome !== PlanResetOutcome.Reset,
                    },
                });
            } catch (error) {
                updateState({
                    result: {
                        message: extractErrorMessage(error),
                        isFailure: true,
                    },
                });
            } finally {
                updateState({
                    redeemingCreditId: undefined,
                });
            }
        }

        const credits = (inputs.resetCredits || []).toSorted((first, second) => {
            return (first.expiresAt ?? Infinity) - (second.expiresAt ?? Infinity);
        });

        return html`
            <div class="heading">
                Free resets
                ${inputs.resetCreditCount == undefined
                    ? nothing
                    : html`
                          <span class="muted">${inputs.resetCreditCount} left</span>
                      `}
            </div>
            ${state.result
                ? html`
                      <span class=${state.result.isFailure ? 'failure' : ''}>
                          ${state.result.message}
                      </span>
                  `
                : nothing}
            ${credits.map((credit) => {
                const isRedeemable = canRedeem(credit);
                function canStillRedeem() {
                    return (
                        isRedeemable &&
                        inputs.resetCredits?.some((currentCredit) => {
                            return currentCredit.id === credit.id && canRedeem(currentCredit);
                        })
                    );
                }
                return html`
                    <div class="credit">
                        <div class="credit-text">
                            <span>${credit.title || 'Free reset'}</span>
                            ${credit.description
                                ? html`
                                      <span class="muted">${credit.description}</span>
                                  `
                                : nothing}
                            <span class="muted">
                                Granted
                                ${formatLocalTime(credit.grantedAt, {
                                    month: 'short',
                                    day: 'numeric',
                                    hourCycle: inputs.hourCycle,
                                })}${credit.expiresAt
                                    ? html`
                                          , expires
                                          <${ViraRelativeTime.assign({
                                              time: createFullDateInUserTimezone(credit.expiresAt),
                                          })}></${ViraRelativeTime}>
                                      `
                                    : ', never expires'}
                            </span>
                        </div>
                        ${isAdmin
                            ? html`
                                  <div class="buttons">
                                      ${state.confirmingCreditId === credit.id
                                          ? html`
                                                <${ViraButton.assign({
                                                    text: 'Cancel',
                                                    color: ViraColorVariant.Neutral,
                                                    buttonEmphasis: ViraEmphasis.Subtle,
                                                    buttonSize: ViraSize.Small,
                                                })}
                                                    ${listen('click', () => {
                                                        updateState({
                                                            confirmingCreditId: undefined,
                                                        });
                                                    })}
                                                ></${ViraButton}>
                                                <${ViraButton.assign({
                                                    text: 'Reset now',
                                                    color: ViraColorVariant.Danger,
                                                    buttonSize: ViraSize.Small,
                                                    isDisabled: !isRedeemable,
                                                })}
                                                    ${listen('click', async () => {
                                                        if (
                                                            state.confirmingCreditId !==
                                                                credit.id ||
                                                            !canStillRedeem()
                                                        ) {
                                                            return;
                                                        }
                                                        await redeem(credit.id);
                                                    })}
                                                ></${ViraButton}>
                                            `
                                          : html`
                                                <${ViraButton.assign({
                                                    text:
                                                        state.redeemingCreditId === credit.id
                                                            ? statusButtonTexts[
                                                                  PlanResetCreditStatus.Redeeming
                                                              ]
                                                            : statusButtonTexts[credit.status],
                                                    buttonSize: ViraSize.Small,
                                                    isDisabled: !isRedeemable,
                                                })}
                                                    ${listen('click', () => {
                                                        if (!canStillRedeem()) {
                                                            return;
                                                        }
                                                        updateState({
                                                            confirmingCreditId: credit.id,
                                                        });
                                                    })}
                                                ></${ViraButton}>
                                            `}
                                  </div>
                              `
                            : nothing}
                    </div>
                `;
            })}
            ${credits.length
                ? nothing
                : html`
                      <span class="muted">
                          ${inputs.resetCreditCount
                              ? "Codex didn't list them, so they can't be used from here."
                              : 'None left.'}
                      </span>
                  `}
        `;
    },
});
