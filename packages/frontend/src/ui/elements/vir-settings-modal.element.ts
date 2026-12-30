// cspell:words forgejo, gitea

import {
    accountSettingKeys,
    checkPathEndpoint,
    defaultSettings,
    ForgeType,
    restartDaemonEndpoint,
    settingsEndpoint,
    settingsJsonSchema,
    startAtLoginEndpoint,
    type FolderInfo,
    type Settings,
} from '@agent-storm/common';
import {
    areShortcutsModified,
    defineAppElement,
    fetchApi,
    HourCycle,
    isAdminLoggedIn,
    localStorageClient,
    restoreShortcuts,
    ScreenSize,
    scrollbackLimit,
    settingsCardCss,
    SettingsGroup,
    SettingsSection,
    VirSettingsRow,
    type AppContext,
    type SettingsTarget,
    type ValueUpdate,
} from '@agent-storm/core/frontend';
import {assertWrap, check, checkWrap} from '@augment-vir/assert';
import {
    extractErrorMessage,
    filterMap,
    getEnumValues,
    getObjectTypedEntries,
    getOrSetFromMap,
    pickObjectKeys,
    typedObjectFromEntries,
    type JsonValue,
    type SelectFrom,
} from '@augment-vir/common';
import {extractEventTarget} from '@augment-vir/web';
import {colorCss} from '@electrovir/color';
import {HttpMethod} from '@rest-vir/api';
import {
    asyncProp,
    css,
    guard,
    html,
    keyed,
    listen,
    nothing,
    onDomCreated,
    type HtmlInterpolation,
    type Observable,
} from 'element-vir';
import {
    createSizedIcon,
    LucideArrowLeftIcon,
    LucideSearchIcon,
    ViraButton,
    ViraCheckbox,
    ViraColorVariant,
    ViraDropdown,
    ViraEmphasis,
    ViraIcon,
    ViraInput,
    ViraInputType,
    ViraModal,
    ViraSize,
    viraThemeByKeys,
    ViraThemeSwitcher,
    type ViraDropdownOption,
} from 'vira';
import {listActivityToggles, setActivityEnabled} from '../../util/activity-toggles.js';
import {createBatchedWriter} from '../../util/batched-writer.js';
import {
    findSettingsPage,
    listSettingsPages,
    type SettingsPage,
    type SettingsPageSection,
} from '../../util/settings-sections.js';
import {VirSettingsAccount} from './vir-settings-account.element.js';
import {toFolderLabel, VirSettingsFolders} from './vir-settings-folders.element.js';
import {VirSettingsKeyboardShortcuts} from './vir-settings-keyboard-shortcuts.element.js';
import {VirSettingsNotifications} from './vir-settings-notifications.element.js';
import {VirSettingsPlugins} from './vir-settings-plugins.element.js';
import {VirSettingsSchemaRow, type SettingSchema} from './vir-settings-schema-row.element.js';
import {VirSettingsTypography} from './vir-settings-typography.element.js';
import {VirSettingsUsers} from './vir-settings-users.element.js';

const folderPickerOptionsBySnapshot = new WeakMap<
    ReadonlyMap<FolderInfo['path'], FolderInfo>,
    ReadonlyArray<Readonly<ViraDropdownOption>>
>();
const searchIndexesByPages = new WeakMap<
    ReadonlyArray<SettingsPage>,
    ReturnType<typeof createSettingsSearchIndex>
>();
const navigationGroupsByPages = new WeakMap<
    ReadonlyArray<SettingsPage>,
    ReadonlyMap<SettingsGroup | undefined, ReadonlyArray<SettingsPage>>
>();

function createSettingsSearchIndex(pages: ReadonlyArray<SettingsPage>) {
    const sections: SettingsPageSection[] = [];
    const pagesBySectionId = new Map<string, Set<SettingsPage>>();
    pages.forEach((page) => {
        page.sections.forEach((section) => {
            sections.push(section);
            getOrSetFromMap(pagesBySectionId, section.id, () => new Set()).add(page);
        });
    });
    return {
        sections,
        pagesBySectionId,
    };
}

/** Each forge with settings to show. A forge with none gets no card. */
const forgeCards = getEnumValues(ForgeType)
    .map((forgeType) => {
        const forgeSchema = settingsJsonSchema.properties.forges.properties[forgeType];
        return {
            forgeType,
            title: forgeSchema.title,
            properties: getObjectTypedEntries(
                forgeSchema.properties satisfies object as Readonly<
                    Record<string, SettingSchema & Readonly<{default: unknown}>>
                >,
            ),
        };
    })
    .filter((card) => card.properties.length);

function readForgeSetting(settings: Readonly<Settings>, forgeType: ForgeType, key: string) {
    return (settings.forges[forgeType] satisfies object as Readonly<Record<string, unknown>>)[key];
}

function setForgeSettings(
    settings: Readonly<Settings>,
    forgeType: ForgeType,
    forgeSettings: Readonly<Record<string, unknown>>,
): Settings {
    return {
        ...settings,
        forges: {
            ...settings.forges,
            [forgeType]: {
                ...settings.forges[forgeType],
                ...forgeSettings,
            },
        } satisfies Record<ForgeType, object> as Settings['forges'],
    };
}

/** Titles every card of settings that belong to this browser, so they merge into one card. */
const thisBrowserCardTitle = 'This browser';

/** One row of settings that search can show outside its section. */
type SettingsEntry = Readonly<{
    /** The id of the section the row belongs to. */
    sectionId: string;
    /** Consecutive entries with the same title share a card, titled when this is set. */
    cardTitle: string | undefined;
    /** The row's title and description, which search matches. */
    searchText: ReadonlyArray<string | undefined>;
    template: HtmlInterpolation;
}>;

function isDefault({value, defaultValue}: Readonly<{value: unknown; defaultValue: unknown}>) {
    return check.jsonEquals((value ?? null) as JsonValue, (defaultValue ?? null) as JsonValue);
}

type SectionDefaults = Readonly<{
    isModified: (settings: Readonly<Settings>) => boolean;
    restore: ValueUpdate<Settings>;
}>;

/** Puts a section's schema settings back to their defaults. Undefined for a section with none. */
function createSchemaDefaults({
    schemaKeys = [],
}: Readonly<SelectFrom<SettingsPageSection, {schemaKeys: true}>>): SectionDefaults | undefined {
    return schemaKeys.length
        ? {
              isModified(settings) {
                  return schemaKeys.some((key) => {
                      return !isDefault({
                          value: settings[key],
                          defaultValue: defaultSettings[key],
                      });
                  });
              },
              restore(settings) {
                  return {
                      ...settings,
                      ...pickObjectKeys(defaultSettings, schemaKeys),
                  };
              },
          }
        : undefined;
}

/** Sections whose settings don't all come from their schema keys. */
const customSectionDefaults: Readonly<Record<string, SectionDefaults | undefined>> = {
    [SettingsSection.Typography]: {
        isModified(settings) {
            return !isDefault({
                value: settings.typography,
                defaultValue: defaultSettings.typography,
            });
        },
        restore(settings) {
            return {
                ...settings,
                typography: defaultSettings.typography,
            };
        },
    },
    [SettingsSection.KeyboardShortcuts]: {
        isModified: areShortcutsModified,
        restore: restoreShortcuts,
    },
    [SettingsSection.Notifications]: {
        isModified(settings) {
            return !!settings.notifications?.length || !!settings.folderNotifications?.length;
        },
        restore(settings) {
            return {
                ...settings,
                notifications: [],
                folderNotifications: [],
            };
        },
    },
    [SettingsSection.Forges]: {
        isModified(settings) {
            return forgeCards.some((card) => {
                return card.properties.some(
                    ([
                        key,
                        schema,
                    ]) => {
                        return !isDefault({
                            value: readForgeSetting(settings, card.forgeType, key),
                            defaultValue: schema.default,
                        });
                    },
                );
            });
        },
        restore(settings) {
            return forgeCards.reduce((current, card) => {
                return setForgeSettings(
                    current,
                    card.forgeType,
                    typedObjectFromEntries(
                        card.properties.map(
                            ([
                                key,
                                schema,
                            ]) => {
                                return [
                                    key,
                                    schema.default,
                                ];
                            },
                        ),
                    ),
                );
            }, settings);
        },
    },
};

/**
 * The Settings modal: a searchable nav of sections beside the open section's settings. Every change
 * applies at once: it shows here right away and is written to the server shortly after, or when the
 * modal closes.
 */
export const VirSettingsModal = defineAppElement<{
    context: AppContext;
    /** Where the Settings modal is, or was last left in this window. */
    settingsTarget: Observable<SettingsTarget>;
    isSettingsOpen: Observable<boolean>;
}>()({
    tagName: 'vir-settings-modal',
    state() {
        return {
            settings: undefined as Settings | undefined,
            settingsLoad: undefined satisfies undefined as Promise<Settings> | undefined,
            writers: undefined as
                | Readonly<{
                      settings: ReturnType<typeof createBatchedWriter<Settings>>;
                  }>
                | undefined,
            search: '',
            isIndex: true,
            /** Undefined until the modal first closes. Reopening at the same target resumes it. */
            closedTarget: undefined as SettingsTarget | undefined,
            wasOpen: false,
            contentElement: undefined as HTMLElement | undefined,
            /** Captured while scrolling, since a closed `dialog` resets its contents' scroll. */
            contentScrollTop: 0,
            loadError: '',
            saveError: '',
            tlsCertPathError: '',
            scrollbackLimit: localStorageClient.scrollbackLimit.read(),
            /** The scrollback input's text, which may be out of bounds while the user types. */
            scrollbackDraft: undefined as string | undefined,
            isRestartingDaemon: false,
            daemonRestartError: '',
            startAtLoginStatus: asyncProp({
                defaultParams: undefined,
                async updateCallback() {
                    return await fetchApi(startAtLoginEndpoint, HttpMethod.Get).catch(
                        () => undefined,
                    );
                },
            }),
            startAtLoginError: '',
            isSavingStartAtLogin: false,
        };
    },
    styles: css`
        ${settingsCardCss}

        .toolbar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            width: min(875px, calc(100dvw - 134px));
            padding: 4px;
            box-sizing: border-box;

            & ${ViraInput} {
                font-size: 14px;
                font-weight: normal;
                min-width: 0;
                width: 240px;
            }

            &.mobile {
                width: calc(100dvw - 74px);
                font-size: 16px;
                & ${ViraInput} {
                    width: 100%;
                }
            }
        }
        .body {
            display: flex;
            box-sizing: border-box;
            width: min(960px, calc(100dvw - 48px));
            height: min(664px, calc(100dvh - 164px));
            border-top: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
        }
        .nav {
            flex-shrink: 0;
            width: 232px;
            padding-block: 6px 10px;
            box-sizing: border-box;
            overflow-y: auto;
            border-right: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            background: color-mix(in srgb, currentColor 4%, transparent);
            & h3 {
                margin: 0;
                display: flex;
                align-items: center;
                padding: 5px 22px 0;
                min-height: 23px;
                font-size: 14px;
                font-weight: 650;
            }

            & button {
                display: flex;
                align-items: center;
                gap: 10px;
                border: none;
                background: transparent;
                cursor: pointer;
                font: inherit;
                font-size: 14px;
                color: inherit;
                text-align: left;
                border-radius: 0;
                width: 100%;
                min-height: 29px;
                padding: 4px 22px;
                overflow-wrap: anywhere;
                & ${ViraIcon} {
                    flex-shrink: 0;
                }
                &:hover {
                    background: color-mix(in srgb, currentColor 7%, transparent);
                }
                &[aria-current='page'] {
                    ${colorCss(viraThemeByKeys.blue['behind-bg'].body)}
                    font-weight: 600;
                }
            }
        }

        @media (max-height: 815px) {
            .nav {
                padding-block: 4px;
                & h3 {
                    min-height: 21px;
                }
                & button {
                    min-height: 26px;
                    padding-block: 2px;
                }
            }
        }

        .content {
            display: flex;
            flex-direction: column;
            flex-grow: 1;
            gap: 12px;
            min-width: 0;
            padding: 18px 24px;
            overflow-y: auto;
            scrollbar-gutter: stable;

            & > ${ViraButton} {
                align-self: flex-start;
            }

            & > * {
                flex-shrink: 0;
            }
        }

        .header {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            min-height: 32px;

            & h2 {
                margin: 0;
                font-size: 21px;
            }
            & ${ViraDropdown} {
                max-width: 100%;
                min-width: 0;
            }
        }

        .body.mobile {
            width: 100%;
            height: calc(100dvh - 90px);
            & .nav {
                width: 100%;
                border: none;
                & button {
                    min-height: 44px;
                }
            }
            & .content {
                padding: 12px 16px;
            }
        }
        .error {
            padding: 8px 12px;
            border: 1px solid currentColor;
            border-radius: 6px;
            color: ${viraThemeByKeys.red.foreground.body.foreground.value};
            background: ${viraThemeByKeys.red['behind-bg'].body.background.value};
            white-space: pre-wrap;
        }

        .result-section {
            display: flex;
            flex-direction: column;
            gap: 8px;
        }

        .result-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;

            & h3 {
                margin: 0;
                font-size: 14px;
            }
        }

        .muted {
            color: ${viraThemeByKeys.grey.foreground['non-body'].foreground.value};
        }
    `,
    render({inputs, state, updateState, host}) {
        const target = inputs.settingsTarget.value;
        const isAdmin = isAdminLoggedIn();
        const pages = listSettingsPages(inputs.context.settingsSections, isAdmin);
        const isOpen = inputs.isSettingsOpen.value;
        if (isOpen !== state.wasOpen) {
            updateState({
                wasOpen: isOpen,
            });
            if (isOpen) {
                void loadSettings();
                if (isAdmin) {
                    state.startAtLoginStatus.forceUpdate();
                }
                if (target === state.closedTarget) {
                    requestAnimationFrame(() => {
                        if (host.instanceState.contentElement) {
                            host.instanceState.contentElement.scrollTop =
                                host.instanceState.contentScrollTop;
                        }
                    });
                } else {
                    updateState({
                        search: '',
                        isIndex: target.section === SettingsSection.General,
                    });
                }
            }
        }

        function createWriters() {
            return {
                settings: createBatchedWriter<Settings>({
                    delay: {
                        milliseconds: 400,
                    },
                    read() {
                        return fetchApi(settingsEndpoint, HttpMethod.Get);
                    },
                    write(requestData) {
                        return isAdmin
                            ? fetchApi(settingsEndpoint, HttpMethod.Put, {
                                  requestData,
                              })
                            : fetchApi(settingsEndpoint, HttpMethod.Patch, {
                                  requestData: pickObjectKeys(requestData, accountSettingKeys),
                              });
                    },
                    async onSaved({previous, saved, pending}) {
                        updateState({
                            settings: pending.reduce(
                                (value: Settings, update) => update(value),
                                saved,
                            ),
                            saveError: '',
                        });
                        if (previous.useWebgl !== saved.useWebgl) {
                            /** Existing terminals only read `useWebgl` when they're created. */
                            window.location.reload();
                            return;
                        }
                        if (previous.tlsCertPath !== saved.tlsCertPath) {
                            /**
                             * Checked after the write: the certificate lives on the server's
                             * filesystem, so only the backend can stat it.
                             */
                            const checked = saved.tlsCertPath
                                ? await fetchApi(checkPathEndpoint, HttpMethod.Post, {
                                      requestData: {
                                          path: saved.tlsCertPath,
                                      },
                                  })
                                : undefined;
                            updateState({
                                tlsCertPathError:
                                    checked && !checked.exists
                                        ? `No file found at ${checked.resolvedPath}`
                                        : '',
                            });
                        }
                        await inputs.context.folderData.refresh();
                    },
                    onError(error) {
                        updateState({
                            saveError: extractErrorMessage(error),
                        });
                    },
                }),
            };
        }

        async function loadSettings() {
            const writers = host.instanceState.writers || createWriters();
            /** Edits from the last time the modal was open land before the fresh read. */
            const settingsLoad = writers.settings
                .flush()
                .then(() => fetchApi(settingsEndpoint, HttpMethod.Get));
            updateState({
                writers,
                settingsLoad,
                loadError: '',
            });
            try {
                const settings = await settingsLoad;
                if (state.settingsLoad === settingsLoad) {
                    updateState({
                        settings,
                        settingsLoad: undefined,
                    });
                }
            } catch (error: unknown) {
                if (state.settingsLoad === settingsLoad) {
                    updateState({
                        loadError: extractErrorMessage(error),
                        settingsLoad: undefined,
                    });
                }
            }
        }

        function changeSettings(update: ValueUpdate<Settings>) {
            const settings = host.instanceState.settings;
            if (!settings || !state.writers) {
                return;
            }
            updateState({
                settings: update(settings),
                settingsLoad: undefined,
            });
            state.writers.settings.add(update);
        }

        async function close() {
            inputs.isSettingsOpen.setValue(false);
            updateState({
                closedTarget: target,
                scrollbackDraft: undefined,
                daemonRestartError: '',
            });
            await state.writers?.settings.flush();
        }

        async function restartDaemon() {
            if (
                state.isRestartingDaemon ||
                !window.confirm(
                    'Restart the PTY daemon? All running terminal sessions will be killed.',
                )
            ) {
                return;
            }
            updateState({
                isRestartingDaemon: true,
                daemonRestartError: '',
            });
            try {
                await fetchApi(restartDaemonEndpoint, HttpMethod.Post);
                updateState({
                    isRestartingDaemon: false,
                });
            } catch (error: unknown) {
                updateState({
                    isRestartingDaemon: false,
                    daemonRestartError: extractErrorMessage(error),
                });
            }
        }

        async function setStartAtLogin(isEnabled: boolean) {
            if (state.isSavingStartAtLogin) {
                return;
            }
            updateState({
                isSavingStartAtLogin: true,
                startAtLoginError: '',
            });
            try {
                state.startAtLoginStatus.setValue(
                    await fetchApi(startAtLoginEndpoint, HttpMethod.Post, {
                        requestData: {
                            isEnabled,
                        },
                    }),
                );
            } catch (error: unknown) {
                updateState({
                    startAtLoginError: extractErrorMessage(error),
                });
            } finally {
                updateState({
                    isSavingStartAtLogin: false,
                });
            }
        }

        function setScrollbackLimit(text: string) {
            const value = Number(text);
            const isValid =
                !!text &&
                Number.isFinite(value) &&
                value >= scrollbackLimit.min &&
                value <= scrollbackLimit.max;
            const limit = isValid ? Math.round(value) : state.scrollbackLimit;
            if (isValid) {
                localStorageClient.scrollbackLimit.write(limit);
            }
            updateState({
                scrollbackLimit: limit,
                scrollbackDraft: text,
            });
        }

        /**
         * WebKit clamps the scroll of a view that got shorter without firing `scrollend`, which
         * would leave a stale position to restore on the next open.
         */
        function scrollToTop() {
            if (state.contentElement) {
                state.contentElement.scrollTop = 0;
            }
            updateState({
                contentScrollTop: 0,
            });
        }

        function openPage(pageId: string) {
            scrollToTop();
            updateState({
                search: '',
                isIndex: false,
            });
            inputs.settingsTarget.setValue({
                section: pageId,
            });
        }

        function buildEntries(
            settings: Readonly<Settings>,
            sections: ReadonlyArray<SettingsPageSection>,
        ): ReadonlyArray<SettingsEntry> {
            const sectionIds = new Set(sections.map(({id}) => id));
            const showMaintenance = isAdmin && sectionIds.has(SettingsSection.Maintenance);
            const startAtLoginStatus = showMaintenance
                ? state.startAtLoginStatus.lastResolvedValue
                : undefined;
            const hourCycleDescription =
                'Browser default follows its language, even if your OS uses a different clock.';
            const restartDescription =
                'Kills every running terminal session and starts the daemon that holds them again.';
            const startAtLoginDescription =
                'Starts Agent Storm in the background when you log in. Takes effect at your next login.';

            function buildScrollbackEntry(): SettingsEntry {
                const scrollbackDescription = `Lines each terminal keeps, from ${scrollbackLimit.min.toLocaleString()} to ${scrollbackLimit.max.toLocaleString()}.`;
                const isScrollbackDraftValid =
                    state.scrollbackDraft == undefined ||
                    Number(state.scrollbackDraft) === state.scrollbackLimit;
                return {
                    sectionId: SettingsSection.Terminal,
                    cardTitle: thisBrowserCardTitle,
                    searchText: [
                        'Terminal scrollback limit',
                        scrollbackDescription,
                    ],
                    template: html`
                        <${VirSettingsRow.assign({
                            rowTitle: 'Terminal scrollback limit',
                            description: scrollbackDescription,
                            isModified: state.scrollbackLimit !== scrollbackLimit.default,
                        })}
                            ${listen(VirSettingsRow.events.reset, () => {
                                setScrollbackLimit(String(scrollbackLimit.default));
                            })}
                        >
                            <${ViraInput.assign({
                                value: check.isDefined(state.scrollbackDraft)
                                    ? state.scrollbackDraft
                                    : String(state.scrollbackLimit),
                                type: ViraInputType.Number,
                                hasError: !isScrollbackDraftValid,
                            })}
                                ${listen(ViraInput.events.valueChange, (event) => {
                                    setScrollbackLimit(event.detail);
                                })}
                            ></${ViraInput}>
                        </${VirSettingsRow}>
                    `,
                };
            }

            return [
                ...(sectionIds.has(SettingsSection.General)
                    ? [
                          {
                              sectionId: SettingsSection.General,
                              cardTitle: thisBrowserCardTitle,
                              searchText: [
                                  'Theme',
                                  'light dark auto',
                              ],
                              template: html`
                                  <${VirSettingsRow.assign({
                                      rowTitle: 'Theme',
                                  })}>
                                      <${ViraThemeSwitcher.assign({
                                          themeClient: inputs.context.themeClient,
                                      })}></${ViraThemeSwitcher}>
                                  </${VirSettingsRow}>
                              `,
                          },
                          {
                              sectionId: SettingsSection.General,
                              cardTitle: thisBrowserCardTitle,
                              searchText: [
                                  'Clock',
                                  hourCycleDescription,
                                  '12-hour 24-hour time',
                              ],
                              template: html`
                                  <${VirSettingsRow.assign({
                                      rowTitle: 'Clock',
                                      description: hourCycleDescription,
                                      isModified: inputs.context.hourCycle != undefined,
                                  })}
                                      ${listen(VirSettingsRow.events.reset, () => {
                                          localStorageClient.hourCycle.clear();
                                      })}
                                  >
                                      <${ViraDropdown.assign({
                                          options: [
                                              {
                                                  value: '',
                                                  label: 'Browser default',
                                              },
                                              {
                                                  value: HourCycle.H12,
                                                  label: '12-hour',
                                              },
                                              {
                                                  value: HourCycle.H23,
                                                  label: '24-hour',
                                              },
                                          ],
                                          selected: [
                                              inputs.context.hourCycle || '',
                                          ],
                                      })}
                                          ${listen(
                                              ViraDropdown.events.selectedValuesChange,
                                              (event) => {
                                                  localStorageClient.hourCycle.write(
                                                      checkWrap.isEnumValue(
                                                          event.detail[0],
                                                          HourCycle,
                                                      ),
                                                  );
                                              },
                                          )}
                                      ></${ViraDropdown}>
                                  </${VirSettingsRow}>
                              `,
                          },
                      ]
                    : []),
                ...(sectionIds.has(SettingsSection.Terminal) ? [buildScrollbackEntry()] : []),
                ...(sectionIds.has(SettingsSection.Activities)
                    ? listActivityToggles({
                          context: inputs.context,
                          activities: inputs.context.activities,
                      }).map(({activity, isEnabled, isLastEnabled}): SettingsEntry => {
                          const rowTitle = activity.label;
                          return {
                              sectionId: SettingsSection.Activities,
                              cardTitle: undefined,
                              searchText: [
                                  rowTitle,
                              ],
                              template: html`
                                  <${VirSettingsRow.assign({
                                      rowTitle,
                                      description: '',
                                      isModified: isEnabled !== activity.isEnabledByDefault,
                                      isResetDisabled: isLastEnabled,
                                  })}
                                      ${listen(VirSettingsRow.events.reset, () => {
                                          setActivityEnabled({
                                              context: inputs.context,
                                              activity,
                                              isEnabled: activity.isEnabledByDefault,
                                          });
                                      })}
                                  >
                                      <${ViraCheckbox.assign({
                                          value: isEnabled,
                                          isDisabled: isLastEnabled,
                                      })}
                                          ${listen(ViraCheckbox.events.valueChange, (event) => {
                                              setActivityEnabled({
                                                  context: inputs.context,
                                                  activity,
                                                  isEnabled: event.detail,
                                              });
                                          })}
                                      ></${ViraCheckbox}>
                                  </${VirSettingsRow}>
                              `,
                          };
                      })
                    : []),
                ...sections.flatMap((section) => {
                    return (section.schemaKeys || [])
                        .filter((key) => isAdmin || check.isIn(key, accountSettingKeys))
                        .map((key): SettingsEntry => {
                            const schema = settingsJsonSchema.properties[key];
                            return {
                                sectionId: section.id,
                                cardTitle: section.schemaCardTitle,
                                searchText: [
                                    schema.title,
                                    schema.description,
                                ],
                                template: html`
                                    <${VirSettingsSchemaRow.assign({
                                        schema,
                                        value: settings[key],
                                        defaultValue: defaultSettings[key],
                                        errorMessage:
                                            key === 'tlsCertPath'
                                                ? state.tlsCertPathError
                                                : undefined,
                                    })}
                                        ${listen(
                                            VirSettingsSchemaRow.events.valueChange,
                                            (event) => {
                                                changeSettings((current) => {
                                                    return {
                                                        ...current,
                                                        [key]: event.detail,
                                                    };
                                                });
                                            },
                                        )}
                                    ></${VirSettingsSchemaRow}>
                                `,
                            };
                        });
                }),
                ...(sectionIds.has(SettingsSection.Forges)
                    ? forgeCards.flatMap((card) => {
                          return card.properties.map(
                              ([
                                  key,
                                  schema,
                              ]): SettingsEntry => {
                                  return {
                                      sectionId: SettingsSection.Forges,
                                      cardTitle: forgeCards.length > 1 ? card.title : undefined,
                                      searchText: [
                                          schema.title,
                                          schema.description,
                                      ],
                                      template: html`
                                          <${VirSettingsSchemaRow.assign({
                                              schema,
                                              value: readForgeSetting(
                                                  settings,
                                                  card.forgeType,
                                                  key,
                                              ),
                                              defaultValue: schema.default,
                                          })}
                                              ${listen(
                                                  VirSettingsSchemaRow.events.valueChange,
                                                  (event) => {
                                                      changeSettings((current) => {
                                                          return setForgeSettings(
                                                              current,
                                                              card.forgeType,
                                                              {
                                                                  [key]: event.detail,
                                                              },
                                                          );
                                                      });
                                                  },
                                              )}
                                          ></${VirSettingsSchemaRow}>
                                      `,
                                  };
                              },
                          );
                      })
                    : []),
                ...(startAtLoginStatus?.canStartAtLogin
                    ? [
                          {
                              sectionId: SettingsSection.Maintenance,
                              cardTitle: undefined,
                              searchText: [
                                  'Start at login',
                                  startAtLoginDescription,
                              ],
                              template: html`
                                  <${VirSettingsRow.assign({
                                      rowTitle: 'Start at login',
                                      description: startAtLoginDescription,
                                      errorMessage: state.startAtLoginError,
                                  })}>
                                      <${ViraCheckbox.assign({
                                          value: startAtLoginStatus.isStartAtLoginEnabled,
                                          isDisabled: state.isSavingStartAtLogin,
                                      })}
                                          ${listen(
                                              ViraCheckbox.events.valueChange,
                                              async (event) => {
                                                  await setStartAtLogin(event.detail);
                                              },
                                          )}
                                      ></${ViraCheckbox}>
                                  </${VirSettingsRow}>
                              `,
                          } satisfies SettingsEntry,
                      ]
                    : []),
                ...(showMaintenance
                    ? [
                          {
                              sectionId: SettingsSection.Maintenance,
                              cardTitle: undefined,
                              searchText: [
                                  'Restart PTY daemon',
                                  restartDescription,
                              ],
                              template: html`
                                  <${VirSettingsRow.assign({
                                      rowTitle: 'Restart PTY daemon',
                                      description: restartDescription,
                                      errorMessage: state.daemonRestartError,
                                  })}>
                                      <${ViraButton.assign({
                                          text: state.isRestartingDaemon
                                              ? 'Restarting...'
                                              : 'Restart',
                                          color: ViraColorVariant.Danger,
                                          buttonSize: ViraSize.Small,
                                          isDisabled: state.isRestartingDaemon,
                                      })}
                                          ${listen('click', restartDaemon)}
                                      ></${ViraButton}>
                                  </${VirSettingsRow}>
                              `,
                          } satisfies SettingsEntry,
                      ]
                    : []),
            ];
        }

        /** Puts consecutive entries that share a card title into one card. */
        function renderEntries(entries: ReadonlyArray<SettingsEntry>) {
            const cards: HtmlInterpolation[] = [];
            let templates: HtmlInterpolation[] | undefined;
            entries.forEach(({cardTitle, template}, index) => {
                if (!templates || entries[index - 1]?.cardTitle !== cardTitle) {
                    templates = [];
                    cards.push(html`
                        ${cardTitle
                            ? html`
                                  <span class="card-title">${cardTitle}</span>
                              `
                            : nothing}
                        <div class="card">${templates}</div>
                    `);
                }
                templates.push(template);
            });
            return cards;
        }

        const sectionContent: Readonly<
            Record<
                SettingsSection,
                | ((
                      settings: Readonly<Settings>,
                      schemaRows: HtmlInterpolation,
                  ) => HtmlInterpolation)
                | undefined
            >
        > = {
            [SettingsSection.General]: undefined,
            [SettingsSection.Terminal]: undefined,
            [SettingsSection.Ai]: undefined,
            [SettingsSection.Bots]: undefined,
            [SettingsSection.Folders]: undefined,
            [SettingsSection.Forges]: undefined,
            [SettingsSection.Maintenance]: undefined,
            [SettingsSection.Plugins]() {
                return html`
                    <${VirSettingsPlugins.assign({
                        context: inputs.context,
                        pages,
                        pluginId:
                            target.plugin &&
                            inputs.context.plugins.value.response?.plugins.some(
                                (plugin) => plugin.id === target.plugin,
                            )
                                ? target.plugin
                                : undefined,
                    })}></${VirSettingsPlugins}>
                `;
            },
            [SettingsSection.Typography](settings) {
                return html`
                    <span class="card-title">
                        Fonts
                        <small>Just you</small>
                    </span>
                    <${VirSettingsTypography.assign({
                        settings,
                    })}
                        ${listen(VirSettingsTypography.events.settingsChange, (event) => {
                            changeSettings(event.detail);
                        })}
                    ></${VirSettingsTypography}>
                `;
            },
            [SettingsSection.KeyboardShortcuts](settings) {
                return html`
                    <${VirSettingsKeyboardShortcuts.assign({
                        settings,
                        actions: inputs.context.shortcutActions,
                        plugins: inputs.context.plugins.value.runningPlugins,
                    })}
                        ${listen(VirSettingsKeyboardShortcuts.events.settingsChange, (event) => {
                            changeSettings(event.detail);
                        })}
                    ></${VirSettingsKeyboardShortcuts}>
                `;
            },
            [SettingsSection.Notifications](settings) {
                return html`
                    <${VirSettingsNotifications.assign({
                        settings,
                        folderInfo: inputs.context.folderData.value.folderInfo,
                        notificationTypes: inputs.context.notificationTypes,
                        plugins: inputs.context.plugins.value.runningPlugins,
                    })}
                        ${listen(VirSettingsNotifications.events.settingsChange, (event) => {
                            changeSettings(event.detail);
                        })}
                    ></${VirSettingsNotifications}>
                `;
            },
            [SettingsSection.Account]() {
                return html`
                    <${VirSettingsAccount}></${VirSettingsAccount}>
                `;
            },
            [SettingsSection.Users]() {
                return html`
                    <${VirSettingsUsers.assign({
                        folderInfo: inputs.context.folderData.value.folderInfo,
                        plugins: inputs.context.plugins.value.response?.plugins || [],
                    })}></${VirSettingsUsers}>
                `;
            },
            [SettingsSection.Activities](_settings, schemaRows) {
                return html`
                    <span class="muted">Hiding a tab keeps its plugin running.</span>
                    ${schemaRows}
                `;
            },
        };

        function findMatchingPageLabel({label, searchTerms, sections}: Readonly<SettingsPage>) {
            if (
                matchesSearch([
                    label,
                    ...searchTerms,
                ])
            ) {
                return label;
            }
            /**
             * Plugin controls can live inside custom elements. Their section terms provide a way to
             * open the page even when none of the schema rows match.
             */
            const matchingSections = sections.filter((section) => {
                return matchesSearch([
                    section.label,
                    ...section.searchTerms,
                ]);
            });
            if (!matchingSections.length) {
                return undefined;
            }
            return check.isLengthExactly(matchingSections, 1) &&
                matchesSearch([matchingSections[0].label])
                ? `${label} · ${matchingSections[0].label}`
                : label;
        }

        function renderSearchResults(
            entries: ReadonlyArray<SettingsEntry>,
            pagesBySectionId: ReadonlyMap<string, ReadonlySet<SettingsPage>>,
        ) {
            const matchingEntriesByPage = new Map<SettingsPage, SettingsEntry[]>();
            entries.forEach((entry) => {
                const rowPages = pagesBySectionId.get(entry.sectionId);
                if (
                    rowPages &&
                    matchesSearch([
                        entry.cardTitle,
                        ...entry.searchText,
                    ])
                ) {
                    rowPages.forEach((page) => {
                        getOrSetFromMap(matchingEntriesByPage, page, () => []).push(entry);
                    });
                }
            });
            const results = filterMap(
                pages,
                (page) => {
                    const label = findMatchingPageLabel(page);
                    const matches = matchingEntriesByPage.get(page);
                    if (label == undefined && !matches) {
                        return undefined;
                    }
                    return html`
                        <div class="result-section">
                            <div class="result-header">
                                <h3>${label || page.label}</h3>
                                <${ViraButton.assign({
                                    text: 'Open',
                                    buttonSize: ViraSize.Small,
                                    buttonEmphasis: ViraEmphasis.Subtle,
                                    color: ViraColorVariant.Neutral,
                                })}
                                    ${listen('click', () => {
                                        openPage(page.id);
                                    })}
                                ></${ViraButton}>
                            </div>
                            ${matches ? renderEntries(matches) : nothing}
                        </div>
                    `;
                },
                check.isDefined,
            );
            return results.length
                ? results
                : html`
                      <span class="muted">No settings match "${state.search}".</span>
                  `;
        }

        function renderSection(
            section: SettingsPageSection,
            settings: Readonly<Settings>,
            sectionEntries: ReadonlyArray<SettingsEntry>,
        ) {
            const schemaRows = renderEntries(sectionEntries);
            if (section.pluginId != undefined) {
                return section.render
                    ? section.render({
                          context: inputs.context,
                          settings,
                          details: section.id === target.section ? target.details : undefined,
                          folder:
                              section.coreSection === SettingsSection.Folders
                                  ? target.folder
                                  : undefined,
                          schemaRows,
                          changeSettings,
                      })
                    : schemaRows;
            }
            return sectionContent[section.id]?.(settings, schemaRows) ?? schemaRows;
        }

        function renderFolderPicker() {
            const folders = inputs.context.folderData.value.folderInfo;
            const options = getOrSetFromMap(folderPickerOptionsBySnapshot, folders, () => {
                return [
                    {
                        value: '',
                        label: 'All folders · Defaults',
                    },
                    ...Array.from(folders.values(), (folder) => {
                        return {
                            value: folder.path,
                            label: toFolderLabel(folder, folders),
                        };
                    }).toSorted((first, second) => first.label.localeCompare(second.label)),
                ];
            });
            return html`
                <${ViraDropdown.assign({
                    options:
                        target.folder && !folders.has(target.folder)
                            ? [
                                  ...options,
                                  {
                                      value: target.folder,
                                      label: target.folder,
                                  },
                              ]
                            : options,
                    selected: [target.folder || ''],
                    isSearchable: true,
                })}
                    ${listen(ViraDropdown.events.selectedValuesChange, (event) => {
                        scrollToTop();
                        inputs.settingsTarget.setValue({
                            section: SettingsSection.Folders,
                            folder: event.detail[0] || undefined,
                        });
                    })}
                ></${ViraDropdown}>
            `;
        }

        function renderContent() {
            const settings = state.settings;
            if (!settings) {
                return state.loadError
                    ? nothing
                    : html`
                          <span class="muted">Loading...</span>
                      `;
            }
            const searchIndex = isSearching
                ? getOrSetFromMap(searchIndexesByPages, pages, () => {
                      return createSettingsSearchIndex(pages);
                  })
                : undefined;
            const entries = buildEntries(settings, searchIndex?.sections || shownSections);
            if (searchIndex) {
                return renderSearchResults(entries, searchIndex.pagesBySectionId);
            }
            const entriesBySectionId =
                shownSections.length > 1
                    ? Map.groupBy(entries, ({sectionId}) => sectionId)
                    : undefined;
            const folder =
                isAdmin && shownPage.id === SettingsSection.Folders ? selectedFolder : undefined;
            return html`
                ${!shownPage.navigation ||
                (shownPage.id === SettingsSection.Plugins && target.plugin)
                    ? html`
                          <${ViraButton.assign({
                              text: 'All plugins',
                              icon: LucideArrowLeftIcon,
                              buttonSize: ViraSize.Small,
                              buttonEmphasis: ViraEmphasis.Subtle,
                          })}
                              ${listen('click', () => openPage(SettingsSection.Plugins))}
                          ></${ViraButton}>
                      `
                    : nothing}
                ${shownSections.map((section) => {
                    return renderSection(
                        section,
                        settings,
                        entriesBySectionId
                            ? entriesBySectionId.get(section.id) || []
                            : entries.filter(({sectionId}) => sectionId === section.id),
                    );
                })}
                ${folder
                    ? html`
                          <${VirSettingsFolders.assign({
                              settings,
                              folderInfo: inputs.context.folderData.value.folderInfo,
                              folder,
                          })}
                              ${listen(VirSettingsFolders.events.settingsChange, (event) => {
                                  changeSettings(event.detail);
                              })}
                          ></${VirSettingsFolders}>
                      `
                    : nothing}
            `;
        }

        function renderNavigation() {
            const groups = getOrSetFromMap(navigationGroupsByPages, pages, () => {
                return Map.groupBy(pages, ({navigation}) => navigation?.group);
            });
            return html`
                <nav class="nav" aria-label="Settings">
                    ${getEnumValues(SettingsGroup).map((group) => {
                        const items = groups.get(group);
                        return items
                            ? html`
                                  <section>
                                      <h3>${group}</h3>
                                      ${items.map((page) => {
                                          return html`
                                              <button
                                                  type="button"
                                                  aria-current=${page.id === activeNavigationPageId
                                                      ? 'page'
                                                      : 'false'}
                                                  ${listen('click', () => openPage(page.id))}
                                              >
                                                  <${ViraIcon.assign({
                                                      icon: createSizedIcon(
                                                          assertWrap.isDefined(page.navigation)
                                                              .icon,
                                                          16,
                                                      ),
                                                  })}></${ViraIcon}>
                                                  ${page.label}
                                              </button>
                                          `;
                                      })}
                                  </section>
                              `
                            : nothing;
                    })}
                </nav>
            `;
        }

        function renderResetButton() {
            const settings = state.settings;
            if (isSearching || !settings) {
                return nothing;
            }
            const sectionDefaults = shownSections.flatMap((section) => {
                const defaults =
                    section.defaults ||
                    customSectionDefaults[section.id] ||
                    createSchemaDefaults(section);
                return defaults
                    ? [
                          {
                              id: section.id,
                              defaults,
                          },
                      ]
                    : [];
            });
            if (!sectionDefaults.some(({defaults}) => defaults.isModified(settings))) {
                return nothing;
            }
            return html`
                <${ViraButton.assign({
                    text: sectionDefaults.every(({id}) => id === SettingsSection.Typography)
                        ? 'Reset fonts'
                        : 'Restore defaults',
                    buttonSize: ViraSize.Small,
                    buttonEmphasis: ViraEmphasis.Subtle,
                    color: ViraColorVariant.Neutral,
                })}
                    ${listen('click', () => {
                        changeSettings((current) => {
                            return sectionDefaults.reduce((value, {defaults}) => {
                                return defaults.restore(value);
                            }, current);
                        });
                    })}
                ></${ViraButton}>
            `;
        }

        function renderBody() {
            return html`
                <div class="body ${isMobile ? 'mobile' : ''}">
                    ${!isMobile || showIndex
                        ? guard(
                              [
                                  pages,
                                  activeNavigationPageId,
                              ],
                              renderNavigation,
                          )
                        : nothing}
                    ${showIndex
                        ? nothing
                        : keyed(
                              shownPage.id,
                              html`
                                  <div
                                      class="content"
                                      ${onDomCreated((element) => {
                                          updateState({
                                              contentScrollTop: 0,
                                              contentElement: assertWrap.instanceOf(
                                                  element,
                                                  HTMLElement,
                                              ),
                                          });
                                      })}
                                      ${listen('scrollend', (event) => {
                                          updateState({
                                              contentScrollTop: extractEventTarget(
                                                  event,
                                                  HTMLElement,
                                              ).scrollTop,
                                          });
                                      })}
                                  >
                                      <div class="header">
                                          <h2>
                                              ${isSearching ? 'Search results' : shownPage.label}
                                          </h2>
                                          ${!isSearching && shownPage.id === SettingsSection.Folders
                                              ? renderFolderPicker()
                                              : nothing}
                                          ${renderResetButton()}
                                      </div>
                                      ${[
                                          state.loadError,
                                          state.saveError,
                                      ]
                                          .filter(Boolean)
                                          .map((message) => {
                                              return html`
                                                  <div class="error">${message}</div>
                                              `;
                                          })}
                                      ${renderContent()}
                                  </div>
                              `,
                          )}
                </div>
            `;
        }

        const shownPage = assertWrap.isDefined(findSettingsPage(pages, target.section));
        const selectedFolder = target.folder
            ? inputs.context.folderData.value.folderInfo.get(target.folder)
            : undefined;
        const shownSections = shownPage.sections.filter(
            (section) => !(selectedFolder && section.id === SettingsSection.Folders),
        );
        const searchText = state.search.trim().toLowerCase();
        const isSearching = !!searchText;
        const activeNavigationPageId = isSearching
            ? undefined
            : shownPage.navigation
              ? shownPage.id
              : SettingsSection.Plugins;
        const isMobile = inputs.context.screenSize === ScreenSize.Mobile;
        const showIndex = isMobile && state.isIndex && !isSearching;

        function matchesSearch(texts: ReadonlyArray<string | undefined>) {
            return texts.join('\n').toLowerCase().includes(searchText);
        }

        return html`
            <${ViraModal.assign({
                open: isOpen,
                isMobileSize: isMobile,
                noContentPadding: true,
            })}
                ${listen(ViraModal.events.modalClose, close)}
            >
                <div
                    class="toolbar ${isMobile ? 'mobile' : ''}"
                    slot=${ViraModal.slotNames['vira-modal-modal-title']}
                >
                    ${isMobile && !showIndex
                        ? html`
                              <${ViraButton.assign({
                                  text: 'Settings',
                                  color: ViraColorVariant.Info,
                                  icon: LucideArrowLeftIcon,
                                  buttonEmphasis: ViraEmphasis.Subtle,
                                  buttonSize: ViraSize.Small,
                              })}
                                  ${listen('click', () => {
                                      scrollToTop();
                                      updateState({
                                          search: '',
                                          isIndex: true,
                                      });
                                  })}
                              ></${ViraButton}>
                          `
                        : 'Settings'}
                    <${ViraInput.assign({
                        value: state.search,
                        placeholder: 'Search settings',
                        icon: LucideSearchIcon,
                        showClearButton: true,
                    })}
                        ${listen(ViraInput.events.valueChange, (event) => {
                            scrollToTop();
                            updateState({
                                search: event.detail,
                            });
                        })}
                    ></${ViraInput}>
                </div>
                ${isOpen
                    ? renderBody()
                    : state.closedTarget
                      ? guard(
                            [
                                pages,
                                target,
                                state.settings,
                                isMobile,
                            ],
                            renderBody,
                        )
                      : nothing}
            </${ViraModal}>
        `;
    },
});
