import {defineAppElement, settingsCardCss} from '@agent-storm/core/frontend';
import {css, html, listen, nothing, type HtmlInterpolation} from 'element-vir';
import {ViraCheckbox} from 'vira';
import {BotConfigApproval, BotState, type BotRepo} from '../../bots-api.js';
import {setBotsAllowed} from '../../util/bots-folder-menu.js';
import {type BotsSnapshot} from '../../util/bots-state.js';
import {createBusyAction} from '../../util/busy-action.js';
import {approvalTags, botStateTags, renderTag} from './bots-display.js';
import {botViewStyles} from './bots-styles.js';

/** A repo's bots, which only an approved repo has listed by running its config. */
const botRenderers: Readonly<
    Record<BotConfigApproval, (repo: Readonly<BotRepo>) => HtmlInterpolation>
> = {
    [BotConfigApproval.Approved](repo) {
        return repo.bots.length
            ? repo.bots.map((bot) => {
                  return html`
                      <li>
                          ${bot.name}
                          ${renderTag(
                              bot.loadError
                                  ? botStateTags[BotState.Failed]
                                  : botStateTags[bot.state],
                          )}
                      </li>
                  `;
              })
            : repo.listError
              ? nothing
              : html`
                    <li class="faint">The config lists no bots.</li>
                `;
    },
    [BotConfigApproval.Unapproved](repo) {
        return repo.configBotNames.length
            ? repo.configBotNames.map((name) => {
                  return html`
                      <li>${name}</li>
                  `;
              })
            : html`
                  <li class="faint">
                      Its bots show once Allow Bots is on, since listing them runs its TS or JS
                      config.
                  </li>
              `;
    },
};

/** Each repo whose config may list bots, whether Allow Bots is on for it, and its bots. */
export const VirBotsFolders = defineAppElement<{
    snapshot: BotsSnapshot;
}>()({
    tagName: 'vir-bots-folders',
    state() {
        return {
            error: undefined as string | undefined,
            isBusy: false,
        };
    },
    styles: css`
        ${settingsCardCss}
        ${botViewStyles}

        :host {
            display: block;
        }

        .folder {
            display: flex;
            flex-direction: column;
            gap: 6px;
            padding: 12px 16px;
            font-size: 13px;
        }

        .folder-name {
            font-weight: 600;
        }

        ul {
            display: flex;
            flex-direction: column;
            gap: 4px;
            margin: 0;
            padding: 0;
            list-style: none;
        }

        li {
            display: flex;
            align-items: center;
            gap: 6px;
        }
    `,
    render({inputs, state, updateState, host}) {
        const repos = inputs.snapshot.state?.repos;
        const act = createBusyAction({
            host,
            updateState,
        });

        return html`
            <div class="card">
                <div class="card-hint">
                    Check a folder here, or pick Allow Bots in its right-click menu in the Build
                    sidebar, to show its bots in the Bots tab. Each bot stays off until you turn it
                    on there.
                </div>
                ${state.error
                    ? html`
                          <div class="folder error">${state.error}</div>
                      `
                    : nothing}
                ${repos
                    ? repos.length
                        ? repos.map((repo) => {
                              return html`
                                  <div class="folder">
                                      <div class="header">
                                          <${ViraCheckbox.assign({
                                              value: repo.approval === BotConfigApproval.Approved,
                                              isDisabled: state.isBusy,
                                          })}
                                              ${listen(
                                                  ViraCheckbox.events.valueChange,
                                                  async (event) => {
                                                      await act(async () => {
                                                          await setBotsAllowed({
                                                              repo,
                                                              isAllowed: event.detail,
                                                          });
                                                      });
                                                  },
                                              )}
                                          ></${ViraCheckbox}>
                                          <span class="folder-name">${repo.name}</span>
                                          ${renderTag(approvalTags[repo.approval])}
                                      </div>
                                      <div class="faint">${repo.repoPath}</div>
                                      ${repo.listError
                                          ? html`
                                                <div class="error">${repo.listError}</div>
                                            `
                                          : nothing}
                                      <ul>
                                          ${botRenderers[repo.approval](repo)}
                                      </ul>
                                  </div>
                              `;
                          })
                        : html`
                              <div class="card-hint">
                                  No repo in the Build sidebar lists bots in a
                                  .agent-storm/agent-storm.config file.
                              </div>
                          `
                    : html`
                          <div class="card-hint">${inputs.snapshot.loadError || 'Loading…'}</div>
                      `}
            </div>
        `;
    },
});
