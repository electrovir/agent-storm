import {defineSettingsSection, SettingsGroup, SettingsSection} from '@agent-storm/core/frontend';
import {html, listen, nothing} from 'element-vir';
import {
    LucideArrowRightIcon,
    LucideGitPullRequestIcon,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraSize,
} from 'vira';
import {reviewActivityId} from '../../review-api.js';
import {listQueueRepos} from '../../util/pr-queues.js';
import {type ReviewedRepo} from '../../util/pr-reviews.js';
import {findReviewState} from '../../util/review-state.js';
import {VirSettingsReview} from './vir-settings-review.element.js';

/** The init command run in each new review checkout, and the automation around reviews. */
export const reviewSettingsSection = defineSettingsSection<ReviewedRepo>({
    pluginId: reviewActivityId,
    name: 'settings',
    navigation: {
        group: SettingsGroup.Workspace,
        icon: LucideGitPullRequestIcon,
    },
    label: 'Review & watch mode',
    searchTerms: [
        'init command',
        'pull request',
        'watch mode',
        'automatic',
    ],
    schemaCardTitle: 'Automation',
    schemaKeys: [
        'disableAutoWatchMode',
        'disableAutoManualReview',
    ],
    render({context, settings, details, schemaRows, changeSettings}) {
        return html`
            ${schemaRows}
            ${context.settingsSections.some((section) => section.coreSection === SettingsSection.Ai)
                ? html`
                      <${ViraButton.assign({
                          text: 'Review and watch models',
                          color: ViraColorVariant.Info,
                          icon: LucideArrowRightIcon,
                          buttonSize: ViraSize.Small,
                          buttonEmphasis: ViraEmphasis.Subtle,
                      })}
                          ${listen('click', () => {
                              context.openSettings({
                                  section: SettingsSection.Ai,
                              });
                          })}
                      ></${ViraButton}>
                  `
                : nothing}
            <${VirSettingsReview.assign({
                settings,
                reviewRepo: details,
                queueRepos: listQueueRepos(findReviewState(context).prQueues.value),
            })}
                ${listen(VirSettingsReview.events.settingsChange, (event) => {
                    changeSettings(event.detail);
                })}
            ></${VirSettingsReview}>
        `;
    },
});
