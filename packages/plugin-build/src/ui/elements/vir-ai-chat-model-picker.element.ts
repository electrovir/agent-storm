import {settingsEndpoint} from '@agent-storm/common';
import {defineAppElement, fetchApi, isAdminLoggedIn} from '@agent-storm/core/frontend';
import {check} from '@augment-vir/assert';
import {
    extractErrorMessage,
    getEnumValues,
    getOrSetFromMap,
    PromiseQueue,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {extractEventTarget} from '@augment-vir/web';
import {HttpMethod} from '@rest-vir/api';
import {asyncProp, css, defineElementEvent, guard, html, listen, nothing} from 'element-vir';
import {
    createSizedIcon,
    LoaderAnimated24Icon,
    LucideDownloadIcon,
    LucidePencilIcon,
    LucidePlusIcon,
    LucideSearchIcon,
    LucideStarIcon,
    LucideZapIcon,
    tooltip,
    viraFormCssVars,
    ViraIcon,
    viraIconCssVars,
    ViraMenuItem,
    viraShadows,
    viraThemeByKeys,
} from 'vira';
import {
    AiProvider,
    providerLabels,
    usesCustomProvider,
    type AuthMethod,
    type AuthScope,
    type ChatThreadId,
    type CliUpdate,
    type CustomProvider,
    type CustomProviderSummary,
    type ProviderModel,
    type ReasoningEffort,
    type SpeedTierProblem,
} from '../../build-api.js';
import {filterUsableAuthMethods, findLoginAuthMethod} from '../../util/auth-default-settings.js';
import {
    buildClient,
    buildModelListings,
    listenToAuthMethods,
    listenToCliUpdates,
    listenToCustomProviders,
    listenToSpeedTierProblems,
} from '../../util/build-client.js';
import {readFavoriteModels, writeFavoriteModel} from '../../util/favorite-model-settings.js';
import {indexFirstById} from '../../util/index-first-by-id.js';
import {findListedModel, readPickedModelId} from '../../util/provider-model.js';
import {readEffectiveEffort, reasoningEffortLabels} from '../../util/reasoning-effort.js';
import {VirAiChatChipMenu, type ChipMenuControls} from './vir-ai-chat-chip-menu.element.js';
import {VirAiChatCustomProviderForm} from './vir-ai-chat-custom-provider-form.element.js';
import {providerIcons, railProviderIcons} from './vir-ai-chat-model-picker-icons.js';

/** A thread's model choice, as the picker reports it. */
export type ModelSelection = Readonly<{
    provider: AiProvider;
    /** Set only for a `usesCustomProvider` provider. */
    customProviderId: string | undefined;
    /** Empty for the provider's default model. */
    model: string;
    /** Unset when the model has no effort setting or the default effort was kept. */
    effort: ReasoningEffort | undefined;
    /** Unset for standard speed, or when the model has no faster tier. */
    speedTier: string | undefined;
    /** Never set for a model that doesn't support ultracode. */
    isUltracodeEnabled: boolean;
}>;

/** A rail entry: a provider, or one of the user's custom providers. */
type ModelSource = SelectFrom<ModelSelection, {provider: true; customProviderId: true}>;

/** A source, with the auth method its models are listed for. */
type ModelRead = ModelSource &
    Readonly<{
        authMethodId: string | undefined;
    }>;

type PickerRow = ModelSource &
    Readonly<{
        key: string;
        model: Readonly<ProviderModel>;
    }>;

const searchIcon = createSizedIcon(LucideSearchIcon, 16);
const zapIcon = createSizedIcon(LucideZapIcon, 14);
const downloadIcon = createSizedIcon(LucideDownloadIcon, 14);
const loaderIcon = createSizedIcon(LoaderAnimated24Icon, 14);
const pencilIcon = createSizedIcon(LucidePencilIcon, 14);
const starIcon = createSizedIcon(LucideStarIcon, 14);
const plusIcon = createSizedIcon(LucidePlusIcon, 20);

const selectedMenuItem = ViraMenuItem.assign({
    selected: true,
    keepOpenAfterInteraction: true,
});
const unselectedMenuItem = ViraMenuItem.assign({
    selected: false,
    keepOpenAfterInteraction: true,
});

/** Providers that list their own models. Custom providers list theirs on the rail one by one. */
const builtInModelSources = getEnumValues(AiProvider)
    .filter((provider) => !usesCustomProvider[provider])
    .map((provider): ModelSource => {
        return {
            provider,
            customProviderId: undefined,
        };
    });

type ListedCustomProvider = CustomProvider | CustomProviderSummary;

const emptyCustomProviders: ReadonlyArray<ListedCustomProvider> = [];
const speedTierProblemsByAuthMethod = new WeakMap<
    ReadonlyArray<SpeedTierProblem>,
    ReadonlyMap<SpeedTierProblem['authMethodId'], ReadonlyArray<SpeedTierProblem>>
>();
const modelSourcesBySnapshot = new WeakMap<
    ReadonlyArray<ListedCustomProvider>,
    Readonly<{
        sources: ReadonlyArray<ModelSource>;
        sourcesByKey: ReadonlyMap<string, ReadonlyArray<ModelSource>>;
        providersById: ReadonlyMap<string, ListedCustomProvider>;
    }>
>();

function readModelSources(customProviders: ReadonlyArray<ListedCustomProvider>) {
    return getOrSetFromMap(modelSourcesBySnapshot, customProviders, () => {
        const sources = [
            ...builtInModelSources,
            ...customProviders.map((customProvider): ModelSource => {
                return {
                    provider: AiProvider.Custom,
                    customProviderId: customProvider.id,
                };
            }),
        ];
        return {
            sources,
            sourcesByKey: Map.groupBy(sources, toSourceKey),
            providersById: indexFirstById(customProviders),
        };
    });
}

/** Only admins get a custom provider whole, with the fields its form edits. */
function isWholeCustomProvider(
    customProvider: Readonly<ListedCustomProvider>,
): customProvider is CustomProvider {
    return 'baseUrl' in customProvider;
}

function toSourceKey({customProviderId, provider}: ModelSource) {
    return customProviderId || provider;
}

function readProviderLabel(
    provider: AiProvider,
    customProvider: Readonly<ListedCustomProvider> | undefined,
) {
    return customProvider?.name || providerLabels[provider];
}

async function readModelListing(read: ModelRead) {
    try {
        const {models} = await buildModelListings.read(read);
        return {
            ...read,
            list: {
                models,
            },
        };
    } catch (error) {
        return {
            ...read,
            list: {
                errorMessage: extractErrorMessage(error),
            },
        };
    }
}

type ModelListing = Awaited<ReturnType<typeof readModelListing>>;

const listingsBySnapshot = new WeakMap<ReadonlyArray<ModelListing>, Map<string, ModelListing[]>>();

function groupModelListings(listings: ReadonlyArray<ModelListing>) {
    return getOrSetFromMap(listingsBySnapshot, listings, () => {
        const bySource = new Map<string, ModelListing[]>();
        listings.forEach((listing) => {
            getOrSetFromMap(bySource, toSourceKey(listing), () => []).push(listing);
        });
        return bySource;
    });
}

const searchTextByModel = new WeakMap<
    Readonly<ProviderModel>,
    Readonly<
        SelectFrom<
            ProviderModel,
            {
                name: true;
                id: true;
                resolvedId: true;
                description: true;
            }
        >
    >
>();

function cacheModelSearchText(model: Readonly<ProviderModel>) {
    const searchText = {
        name: model.name.toLowerCase(),
        id: model.id.toLowerCase(),
        resolvedId: model.resolvedId?.toLowerCase(),
        description: model.description.toLowerCase(),
    };
    searchTextByModel.set(model, searchText);
    return searchText;
}

const searchMatchesByList = new WeakMap<
    ReadonlyArray<Readonly<ProviderModel>>,
    Readonly<{
        query: string;
        source: Readonly<ModelSource>;
        matches: ReadonlyArray<Readonly<ProviderModel>>;
        rows: ReadonlyArray<PickerRow>;
    }>
>();

function readMatchingRows(
    models: ReadonlyArray<Readonly<ProviderModel>>,
    source: Readonly<ModelSource>,
    query: string,
) {
    const previous = searchMatchesByList.get(models);
    const isSameQuery = previous?.query === query;
    if (
        isSameQuery &&
        previous.source.provider === source.provider &&
        previous.source.customProviderId === source.customProviderId
    ) {
        return previous.rows;
    }
    const matches = isSameQuery
        ? previous.matches
        : (previous && query.includes(previous.query) ? previous.matches : models).filter(
              (model) => {
                  const searchText = searchTextByModel.get(model) || cacheModelSearchText(model);
                  return (
                      searchText.name.includes(query) ||
                      searchText.id.includes(query) ||
                      searchText.resolvedId?.includes(query) ||
                      searchText.description.includes(query)
                  );
              },
          );
    const rows = matches.map((model) => toPickerRow(source, model));
    searchMatchesByList.set(models, {
        query,
        source,
        matches,
        rows,
    });
    return rows;
}

const joinedSearchRowsByPicker = new WeakMap<
    HTMLElement,
    Readonly<{
        rowsBySource: ReadonlyArray<ReadonlyArray<PickerRow>>;
        rows: ReadonlyArray<PickerRow>;
    }>
>();

function joinSearchRows(host: HTMLElement, rowsBySource: ReadonlyArray<ReadonlyArray<PickerRow>>) {
    const cached = joinedSearchRowsByPicker.get(host);
    if (
        cached?.rowsBySource.length === rowsBySource.length &&
        rowsBySource.every((rows, index) => rows === cached.rowsBySource[index])
    ) {
        return cached.rows;
    }
    const rows = rowsBySource.flat();
    joinedSearchRowsByPicker.set(host, {
        rowsBySource,
        rows,
    });
    return rows;
}

const pickerRowByModel = new WeakMap<Readonly<ProviderModel>, PickerRow>();

function toPickerRow(source: Readonly<ModelSource>, model: Readonly<ProviderModel>) {
    const cached = pickerRowByModel.get(model);
    if (
        cached?.provider === source.provider &&
        cached.customProviderId === source.customProviderId
    ) {
        return cached;
    }
    const row: PickerRow = {
        provider: source.provider,
        customProviderId: source.customProviderId,
        key: `${toSourceKey(source)}/${model.id}`,
        model,
    };
    pickerRowByModel.set(model, row);
    return row;
}

const browseRowsByList = new WeakMap<
    ReadonlyArray<Readonly<ProviderModel>>,
    Readonly<
        ModelSource & {
            showsOlderModels: boolean;
            favoriteModels: ReadonlyArray<string>;
            rows: ReadonlyArray<PickerRow>;
            alwaysShownRowCount: number;
        }
    >
>();

const emptyBrowseRows = {
    rows: [],
    alwaysShownRowCount: 0,
};

/** An older model the user didn't star, which only shows once older models are shown. */
function isHiddenOlderRow(row: Readonly<PickerRow>, favoriteModels: ReadonlyArray<string>) {
    return row.model.isLegacy && !favoriteModels.includes(row.key);
}

/** Lists starred older models with the current ones, ahead of the "Show older models" toggle. */
function readBrowseRows({
    models,
    source,
    showsOlderModels,
    favoriteModels,
}: Readonly<{
    models: ReadonlyArray<Readonly<ProviderModel>>;
    source: Readonly<ModelSource>;
    showsOlderModels: boolean;
    favoriteModels: ReadonlyArray<string>;
}>) {
    const cached = browseRowsByList.get(models);
    if (
        cached?.provider === source.provider &&
        cached.customProviderId === source.customProviderId &&
        cached.showsOlderModels === showsOlderModels &&
        cached.favoriteModels === favoriteModels
    ) {
        return cached;
    }
    const allRows = models.map((model) => toPickerRow(source, model));
    const alwaysShownRows = allRows.filter((row) => !isHiddenOlderRow(row, favoriteModels));
    const browseRows = {
        provider: source.provider,
        customProviderId: source.customProviderId,
        showsOlderModels,
        favoriteModels,
        rows: showsOlderModels
            ? [
                  ...alwaysShownRows,
                  ...allRows.filter((row) => isHiddenOlderRow(row, favoriteModels)),
              ]
            : alwaysShownRows,
        alwaysShownRowCount: alwaysShownRows.length,
    };
    browseRowsByList.set(models, browseRows);
    return browseRows;
}

/** Each save writes every plugin setting back, so it must not read before the last one wrote. */
const favoriteSaves = new PromiseQueue();

async function saveFavoriteModel(change: Readonly<{rowKey: string; isFavorite: boolean}>) {
    const settings = writeFavoriteModel({
        /** Starts from the server's latest, so stars from another browser stay. */
        settings: await fetchApi(settingsEndpoint, HttpMethod.Get),
        ...change,
    });
    await fetchApi(settingsEndpoint, HttpMethod.Patch, {
        requestData: {
            accountPluginSettings: settings.accountPluginSettings,
        },
    });
    return settings;
}

/**
 * Picks the model and reasoning effort a thread uses, from a searchable list with a provider rail.
 * Each provider lists the models its CLI offers to the auth method the thread would log in with.
 * Picking another provider's model also picks that provider. The right-hand column lists the
 * selected model's efforts, when it has any. A Speed row under them sets that model's service tier
 * when it offers a faster one, once the provider confirms the thread's auth method gets it. A
 * toggle left of the speed options turns ultracode on for a model that supports it. When the
 * browsed provider's CLI has a newer version, a button beside the search installs it. Below the
 * providers, the rail lists the user's custom providers and a button that adds one. Arrow Up and
 * Down move through the models, Arrow Right moves into the efforts, Arrow Left moves back, and
 * Enter picks.
 */
export const VirAiChatModelPicker = defineAppElement<
    {
        provider: AiProvider;
        /** As on {@link ModelSelection}. */
        customProviderId: string | undefined;
        /** Empty for the provider's default model. */
        model: string;
        /** Unset for the model's default effort. */
        effort: ReasoningEffort | undefined;
        /** Unset for standard speed. */
        speedTier: string | undefined;
        isUltracodeEnabled: boolean;
        /**
         * The auth method ids the thread tries on each provider, as `listAuthMethodCandidates` lists
         * them.
         */
        authCandidateIds: Readonly<Record<AiProvider, ReadonlyArray<string | undefined>>>;
        /** As the auth picker's. */
        authScope: AuthScope | undefined;
        /** Off for a default that no thread runs on yet. */
        checksSpeedTier: boolean;
        /** The thread whose chat history shows why a speed tier check refused or failed. */
        threadId: ChatThreadId | undefined;
        isDisabled: boolean;
    } & PartialWithUndefined<{
        /** Opens the picker in a modal instead of a popover. */
        isMobile: boolean;
    }>
>()({
    tagName: 'vir-ai-chat-model-picker',
    events: {
        modelChange: defineElementEvent<ModelSelection>(),
    },
    state() {
        return {
            isOpen: false,
            hasOpened: false,
            query: '',
            /** Unset for the picked model's source. */
            railSource: undefined as ModelSource | undefined,
            /** Shown in place of the models while adding or editing a custom provider. */
            customProviderForm: undefined as
                | Readonly<{
                      /** Unset while adding one. */
                      customProvider: Readonly<CustomProvider> | undefined;
                  }>
                | undefined,
            /** Undefined until the list loads. */
            customProviders: undefined as ReadonlyArray<ListedCustomProvider> | undefined,
            highlightedIndex: 0,
            /**
             * What this picker last reported while open, shown in place of the inputs until it
             * closes. A thread's inputs only change once the server has stopped its AI process, and
             * an effort picked before then would otherwise switch back to the old model.
             */
            pickedSelection: undefined as ModelSelection | undefined,
            showsOlderModels: false,
            /** Row keys of the models the user starred, loaded each time the picker opens. */
            favoriteModels: [] as ReadonlyArray<string>,
            /** The effort row the keyboard is on. Undefined while it is on the model rows. */
            effortIndex: undefined as number | undefined,
            menuControls: undefined as ChipMenuControls | undefined,
            /** Undefined until the list loads. */
            authMethods: undefined as ReadonlyArray<AuthMethod> | undefined,
            speedTierProblems: [] as ReadonlyArray<SpeedTierProblem>,
            cliUpdates: [] as ReadonlyArray<CliUpdate>,
            /**
             * The speed tier check whose result still counts. Each check is its own object, and
             * anything picked or closed since drops it.
             */
            speedTierCheck: undefined as Readonly<{speedTier: string}> | undefined,
            /** Why the last check refused a tier, or why it failed, until the picker closes. */
            checkProblem: undefined as
                | Readonly<{
                      speedTier: string;
                      problem: string;
                  }>
                | undefined,
            /** Each source's models, as listed for the auth method its threads log in with. */
            modelRead: asyncProp({
                async updateCallback({
                    reads,
                }: Readonly<{
                    reads: ReadonlyArray<ModelRead>;
                    readCount: number;
                }>) {
                    return await Promise.all(reads.map(readModelListing));
                },
            }),
            /** Goes up to read the models again. */
            modelReadCount: 0,
            removers: [] as ReadonlyArray<() => void | Promise<void>>,
        };
    },
    init({inputs, state, updateState}) {
        function readModelsAgain() {
            buildModelListings.invalidate();
            updateState({
                modelReadCount: state.modelReadCount + 1,
            });
        }
        updateState({
            removers: [
                listenToCliUpdates({
                    onList({cliUpdates}) {
                        updateState({
                            cliUpdates,
                        });
                    },
                }),
                listenToAuthMethods({
                    onList({authMethods}) {
                        updateState({
                            authMethods,
                        });
                    },
                }),
                listenToCustomProviders({
                    onList({customProviders}) {
                        const hasProviderCatalog = state.customProviders != undefined;
                        updateState({
                            customProviders,
                        });
                        /** An edited provider lists other models for the same auth method. */
                        if (hasProviderCatalog) {
                            readModelsAgain();
                        }
                    },
                }),
                buildClient.listen('modelsChanged', readModelsAgain),
                buildClient.listenToReconnect(readModelsAgain),
                ...(inputs.checksSpeedTier
                    ? [
                          listenToSpeedTierProblems({
                              onList({speedTierProblems}) {
                                  updateState({
                                      speedTierProblems,
                                  });
                              },
                          }),
                      ]
                    : []),
            ],
        });
    },
    cleanup({state}) {
        buildModelListings.invalidate();
        void Promise.all(state.removers.map(async (remove) => await remove()));
    },
    styles() {
        const textColor = viraThemeByKeys.grey.foreground.body.foreground.value;
        const mutedColor = viraThemeByKeys.grey.foreground['non-body'].foreground.value;
        const faintColor = viraThemeByKeys.grey.foreground.placeholder.foreground.value;
        const borderColor = viraThemeByKeys.grey.foreground.decoration.foreground.value;
        const selectedBackground = viraThemeByKeys.grey['behind-fg']['small-body'].background.value;
        const hoverBackground = selectedBackground;

        return css`
            :host {
                display: flex;
                min-width: 0;
                font-size: 14px;
                color: ${textColor};
            }

            button {
                font: inherit;
                color: inherit;
                background: none;
                border: none;
                padding: 0;
                cursor: pointer;
                text-align: left;
            }

            .model-button {
                display: inline-flex;
                align-items: center;
                gap: 6px;
                height: 28px;
                padding: 0 8px;
                min-width: 0;
                border-radius: 8px;
                font-weight: 500;
                white-space: nowrap;
                color: ${mutedColor};

                &:hover,
                &.open {
                    background-color: ${hoverBackground};
                    color: ${textColor};
                }

                & .model-label {
                    min-width: 0;
                    max-width: 224px;
                    overflow: hidden;
                    text-overflow: ellipsis;
                }

                & ${ViraIcon}, & .logo {
                    flex-shrink: 0;
                }

                & .logo {
                    width: 16px;
                    height: 16px;
                }
            }

            .zap {
                color: ${viraThemeByKeys.yellow.foreground.body.foreground.value};

                &.unavailable {
                    opacity: 0.4;
                }
            }

            .popover {
                display: flex;
                flex-direction: column;
                max-width: calc(100vw - 32px);
                overflow: hidden;
                border-radius: 8px;
                border: 1px solid ${borderColor};
                background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground.value};
                ${viraShadows.menuShadow}
            }

            .columns {
                display: flex;
                min-height: 0;
            }

            .rail {
                display: flex;
                flex-direction: column;
                flex-shrink: 0;
                gap: 4px;
                width: 44px;
                padding: 4px;
                box-sizing: border-box;
                overflow-y: auto;
                /** With macOS set to always show scroll bars, a scroll bar here squeezes the buttons. */
                scrollbar-width: none;

                & .rail-button {
                    position: relative;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    aspect-ratio: 1;
                    border-radius: 6px;

                    &:hover,
                    &:focus-visible {
                        background-color: ${hoverBackground};
                        outline: none;
                    }

                    &.active::after {
                        content: '';
                        position: absolute;
                        right: -1px;
                        top: 10px;
                        bottom: 10px;
                        width: 3px;
                        border-radius: 2px;
                        background-color: ${viraThemeByKeys.blue.foreground.body.foreground.value};
                    }

                    &.add {
                        color: ${mutedColor};
                    }
                }
            }

            .column {
                display: flex;
                flex-direction: column;
                min-height: 0;
                min-width: 0;
                border-left: 1px solid ${borderColor};
            }

            .models-column {
                width: 280px;
            }

            .form-column {
                width: 320px;
                overflow-y: auto;

                & ${VirAiChatCustomProviderForm} {
                    padding: 10px 12px 12px;
                }
            }

            .efforts-column {
                width: 192px;
                flex-shrink: 0;

                /**
                 * With macOS set to always show scroll bars, a scroll bar here takes width from
                 * the rows' highlight. The list is short enough that it doesn't need one.
                 */
                & .list {
                    scrollbar-width: none;
                }
            }

            .column-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                /** The search input and the plain label otherwise size the columns' rows unevenly. */
                height: 20px;
                margin: 10px 12px 0;
                padding-bottom: 6px;
                border-bottom: 1px solid ${borderColor};
                font-size: 13px;
                color: ${mutedColor};
                position: relative;

                & span {
                    min-width: 0;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    white-space: nowrap;

                    &:first-child {
                        flex-shrink: 0;
                    }
                }

                &.search {
                    &:focus-within {
                        border-bottom-color: ${viraThemeByKeys.blue.foreground.body.foreground
                            .value};
                    }

                    & ${ViraIcon} {
                        flex-shrink: 0;
                        color: ${faintColor};
                    }
                }

                & input {
                    flex-grow: 1;
                    min-width: 0;
                    font: inherit;
                    font-size: 14px;
                    color: ${textColor};
                    background: none;
                    border: none;
                    outline: none;
                    padding: 0;

                    &::placeholder {
                        color: ${faintColor};
                    }
                }
            }

            .list {
                display: flex;
                flex-direction: column;
                padding: 4px 0;
                overflow-y: auto;
                overscroll-behavior: contain;
                min-height: 0;
            }

            ${ViraMenuItem} {
                /* TODO: remove this font pin once agent-storm uses a vira version whose ViraMenu sets its own font. */
                font-size: 14px;

                &[data-highlighted] {
                    background-color: ${viraFormCssVars['vira-form-selection-hover-color'].value};
                }

                /**
                 * One wrapper for the label and star: ViraMenuItem's slot is a block, and a click
                 * on its row also clicks every other slotted element.
                 */
                & .option-row {
                    display: flex;
                    align-items: center;
                    gap: 6px;
                    min-width: 0;
                }

                & .option-label {
                    flex-grow: 1;
                    min-width: 0;
                    overflow: hidden;
                    text-overflow: ellipsis;
                }

                & .option-provider {
                    margin-left: 6px;
                    color: ${faintColor};
                }

                & .favorite-button {
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    flex-shrink: 0;
                    width: 20px;
                    height: 20px;
                    border-radius: 4px;
                    color: ${faintColor};
                    visibility: hidden;

                    &:hover {
                        color: ${textColor};
                    }

                    &.favorite {
                        visibility: visible;
                        color: ${textColor};
                        ${viraIconCssVars['vira-icon-fill-color'].name}: currentColor;
                    }

                    & ${ViraIcon} {
                        color: inherit;
                    }
                }

                &:hover .favorite-button,
                &[data-highlighted] .favorite-button {
                    visibility: visible;
                }

                @media (hover: none) {
                    & .favorite-button {
                        visibility: visible;
                    }
                }

                &.older-toggle {
                    font-size: 12px;
                    color: ${faintColor};
                }
            }

            .speed {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 12px;
                padding: 6px 12px;
                border-top: 1px solid ${borderColor};
                font-size: 13px;
                color: ${mutedColor};

                & .segments {
                    display: inline-flex;
                    gap: 2px;
                    padding: 2px;
                    border-radius: 6px;
                    background-color: ${selectedBackground};
                }

                & .segment {
                    display: inline-flex;
                    align-items: center;
                    gap: 4px;
                    padding: 2px 8px;
                    border-radius: 4px;

                    &[aria-checked='true'] {
                        background-color: ${viraThemeByKeys.grey['behind-bg'].body.foreground
                            .value};
                        color: ${textColor};
                    }

                    &:focus-visible {
                        outline: 2px solid ${viraThemeByKeys.blue.foreground.body.foreground.value};
                        outline-offset: -2px;
                    }

                    &[aria-disabled='true'] {
                        cursor: default;
                        color: ${faintColor};

                        & .zap {
                            opacity: 0.4;
                        }
                    }
                }

                & .speed-controls {
                    display: flex;
                    align-items: center;
                    gap: 8px;
                }

                & .retry {
                    color: ${viraThemeByKeys.blue.foreground.body.foreground.value};
                }
            }

            .header-button {
                display: flex;
                align-items: center;
                justify-content: center;
                flex-shrink: 0;
                width: 24px;
                height: 24px;
                /** Keeps the header as tall as the other columns'. */
                margin: -2px 0;
                border-radius: 6px;
                color: ${mutedColor};

                &:hover,
                &:focus-visible {
                    background-color: ${hoverBackground};
                    color: ${textColor};
                    outline: none;
                }

                &.failed {
                    color: ${viraThemeByKeys.red.foreground.body.foreground.value};
                }

                &[aria-disabled='true'] {
                    cursor: default;
                }

                && ${ViraIcon} {
                    color: inherit;
                }
            }

            .logo {
                flex-shrink: 0;
                width: 20px;
                height: 20px;
            }

            .empty {
                padding: 12px;
                text-align: center;
                color: ${mutedColor};
                font-size: 14px;
            }
        `;
    },
    render({inputs, state, updateState, dispatch, events, host}) {
        const selection = state.pickedSelection || inputs;
        const authMethods = state.authMethods;
        const {sources, sourcesByKey, providersById} = readModelSources(
            state.customProviders || emptyCustomProviders,
        );
        const readsBySource = new Map<string, ModelRead>();
        function toModelRead({provider, customProviderId}: ModelSource) {
            if (!authMethods) {
                return undefined;
            }
            const key = toSourceKey({
                provider,
                customProviderId,
            });
            const cached = readsBySource.get(key);
            if (cached) {
                return cached;
            }
            const read = {
                provider,
                customProviderId,
                authMethodId: findLoginAuthMethod({
                    candidateIds: inputs.authCandidateIds[provider],
                    authMethods: filterUsableAuthMethods({
                        authMethods,
                        provider,
                        customProviderId,
                        scope: inputs.authScope,
                    }),
                })?.id,
            };
            readsBySource.set(key, read);
            return read;
        }
        if (authMethods) {
            state.modelRead.update({
                reads: (state.hasOpened
                    ? sources
                    : sourcesByKey.get(toSourceKey(selection)) || []
                ).flatMap((source) => toModelRead(source) || []),
                readCount: state.modelReadCount,
            });
        }
        const listings = state.modelRead.lastResolvedValue;
        const listingsBySource = listings && groupModelListings(listings);
        function findCustomProvider(customProviderId: string | undefined) {
            return customProviderId == undefined ? undefined : providersById.get(customProviderId);
        }
        /** Undefined while the source's models load. */
        function findModelList(source: ModelSource) {
            if (
                source.customProviderId &&
                state.customProviders &&
                !findCustomProvider(source.customProviderId)
            ) {
                return {
                    errorMessage: 'This custom provider was deleted.',
                };
            }
            const sourceRead = toModelRead(source);
            return (
                sourceRead &&
                listingsBySource
                    ?.get(toSourceKey(sourceRead))
                    ?.find(({authMethodId}) => authMethodId === sourceRead.authMethodId)?.list
            );
        }
        function findMatchingRows(source: ModelSource, searchQuery: string) {
            const list = findModelList(source);
            if (!list || !('models' in list)) {
                return emptyBrowseRows.rows;
            }
            return readMatchingRows(list.models, source, searchQuery);
        }
        const activeSource: ModelSource = state.railSource || selection;
        const query = state.query.trim().toLowerCase();
        const showsModelRows = state.isOpen && !state.customProviderForm;
        const activeList = showsModelRows && !query ? findModelList(activeSource) : undefined;
        const activeModels = activeList && 'models' in activeList ? activeList.models : undefined;
        const {rows: browseRows, alwaysShownRowCount} = activeModels?.length
            ? readBrowseRows({
                  models: activeModels,
                  source: activeSource,
                  showsOlderModels: state.showsOlderModels,
                  favoriteModels: state.favoriteModels,
              })
            : emptyBrowseRows;
        const rows =
            showsModelRows && query
                ? joinSearchRows(
                      host,
                      sources.map((source) => findMatchingRows(source, query)),
                  )
                : browseRows;
        /** Search always includes older models, so the toggle only shows while browsing. */
        const hasOlderToggle = alwaysShownRowCount < (activeModels?.length || 0);
        /** The older-models toggle trails the rows, so it takes the index after the last row. */
        const highlightCount = rows.length + (hasOlderToggle ? 1 : 0);
        function findSelectedRow() {
            const matchingSources = sourcesByKey.get(toSourceKey(selection));
            if (!matchingSources) {
                return undefined;
            }
            for (const source of matchingSources) {
                const list = findModelList(source);
                const model =
                    list && 'models' in list && findListedModel(list.models, selection.model);
                if (model) {
                    return toPickerRow(source, model);
                }
            }
            return undefined;
        }
        const selectedRow = findSelectedRow();
        const highlightedRow = rows[state.highlightedIndex];
        const efforts = selectedRow?.model.supportedEfforts || [];
        const selectedEffort = readEffectiveEffort({
            model: selectedRow?.model,
            effort: selection.effort,
        });
        const speedTiers = selectedRow?.model.speedTiers || [];
        const supportsUltracode = !!selectedRow?.model.supportsUltracode;
        const selectedSpeedTier = speedTiers.find((tier) => tier.id === selection.speedTier);
        const checkedAuthMethodId = toModelRead(selection)?.authMethodId;
        const isSpeedTierCheckPending = inputs.checksSpeedTier && !authMethods;
        const authMethodProblems =
            speedTiers.length && checkedAuthMethodId != undefined && state.speedTierProblems.length
                ? getOrSetFromMap(speedTierProblemsByAuthMethod, state.speedTierProblems, () => {
                      return Map.groupBy(state.speedTierProblems, ({authMethodId}) => authMethodId);
                  }).get(checkedAuthMethodId)
                : undefined;
        const speedTierProblems = speedTiers.flatMap((tier) => {
            const problem =
                authMethodProblems?.find((saved) => {
                    return (
                        saved.provider === selection.provider &&
                        saved.speedTier === tier.id &&
                        saved.expiresAt > Date.now()
                    );
                })?.problem ||
                (state.checkProblem?.speedTier === tier.id ? state.checkProblem.problem : '');
            return problem
                ? [
                      {
                          tier,
                          problem,
                      },
                  ]
                : [];
        });
        const selectedSpeedTierProblem = speedTierProblems.find(
            ({tier}) => tier.id === selectedSpeedTier?.id,
        )?.problem;
        const emptyLabel = query
            ? 'No models found'
            : activeList
              ? 'errorMessage' in activeList
                  ? activeList.errorMessage
                  : 'No models found'
              : 'Loading…';
        const modelName = selectedRow?.model.name || selection.model || 'Default model';
        const cliUpdate = query
            ? undefined
            : state.cliUpdates.find((update) => update.provider === activeSource.provider);
        const selectedLogoDataUrl = findCustomProvider(selection.customProviderId)?.logoDataUrl;
        const activeCustomProvider = query
            ? undefined
            : findCustomProvider(activeSource.customProviderId);
        const editableCustomProvider =
            activeCustomProvider && isWholeCustomProvider(activeCustomProvider)
                ? activeCustomProvider
                : undefined;

        function highlightRow(index: number) {
            if (index !== state.highlightedIndex) {
                updateState({
                    highlightedIndex: index,
                    effortIndex: undefined,
                });
            }
        }

        /** Keeps the highlight in place: on the first older model when shown, else on the toggle. */
        function toggleOlderModels() {
            updateState({
                showsOlderModels: !state.showsOlderModels,
                highlightedIndex: alwaysShownRowCount,
                effortIndex: undefined,
            });
            focusSearch();
        }

        function emitModelChange({
            row,
            effort,
            speedTier,
            isUltracodeEnabled,
        }: Readonly<{
            row: PickerRow;
            effort: ReasoningEffort | undefined;
            speedTier: string | undefined;
            isUltracodeEnabled: boolean;
        }>) {
            const pickedSelection: ModelSelection = {
                provider: row.provider,
                customProviderId: row.customProviderId,
                model: readPickedModelId({
                    model: row.model,
                    selectedModel: selectedRow?.model,
                    currentModelId: selection.model,
                }),
                effort: effort && row.model.supportedEfforts.includes(effort) ? effort : undefined,
                speedTier: row.model.speedTiers.some((tier) => tier.id === speedTier)
                    ? speedTier
                    : undefined,
                isUltracodeEnabled: row.model.supportsUltracode && isUltracodeEnabled,
            };
            updateState({
                pickedSelection,
                speedTierCheck: undefined,
            });
            dispatch(
                new events.modelChange({
                    detail: pickedSelection,
                }),
            );
        }

        /** A function, so TypeScript doesn't keep `pickSpeedTier`'s narrowing of the check. */
        function isPendingCheck(speedTierCheck: object) {
            return state.speedTierCheck === speedTierCheck;
        }

        /**
         * Picks a faster tier only once the provider confirms the auth method gets it, since a
         * refused one would quietly run at standard speed.
         */
        async function pickSpeedTier({
            row,
            speedTier,
            isCheckSkipped,
        }: Readonly<{
            row: PickerRow;
            /** Unset for standard speed. */
            speedTier: string | undefined;
            /** For a tier the thread already uses, which needs no check to keep. */
            isCheckSkipped: boolean;
        }>) {
            if (state.speedTierCheck) {
                return;
            } else if (!speedTier || !inputs.checksSpeedTier || isCheckSkipped) {
                emitModelChange({
                    row,
                    effort: selection.effort,
                    speedTier,
                    isUltracodeEnabled: selection.isUltracodeEnabled,
                });
                return;
            } else if (!checkedAuthMethodId) {
                return;
            }
            const speedTierCheck = {
                speedTier,
            };
            updateState({
                speedTierCheck,
                checkProblem: undefined,
            });
            try {
                const {problem} = await buildClient.call('checkSpeedTier', {
                    provider: row.provider,
                    authMethodId: checkedAuthMethodId,
                    model: readPickedModelId({
                        model: row.model,
                        selectedModel: selectedRow?.model,
                        currentModelId: selection.model,
                    }),
                    speedTier,
                    threadId: inputs.threadId,
                });
                if (!isPendingCheck(speedTierCheck)) {
                    return;
                } else if (problem) {
                    updateState({
                        checkProblem: {
                            speedTier,
                            problem,
                        },
                    });
                } else {
                    emitModelChange({
                        row,
                        effort: selection.effort,
                        speedTier,
                        isUltracodeEnabled: selection.isUltracodeEnabled,
                    });
                }
            } catch (error) {
                if (isPendingCheck(speedTierCheck)) {
                    updateState({
                        checkProblem: {
                            speedTier,
                            problem: `Checking failed: ${extractErrorMessage(error)}`,
                        },
                    });
                }
            } finally {
                if (isPendingCheck(speedTierCheck)) {
                    updateState({
                        speedTierCheck: undefined,
                    });
                }
            }
        }

        function pick({
            row,
            effort,
        }: Readonly<{row: PickerRow; effort: ReasoningEffort | undefined}>) {
            emitModelChange({
                row,
                effort,
                speedTier: selection.speedTier,
                isUltracodeEnabled: selection.isUltracodeEnabled,
            });
            /** Closing clears the picked selection, so it comes after the pick. */
            state.menuControls?.hide();
        }

        /**
         * Stays open on a model with reasoning efforts, with the efforts column focused, so the
         * effort can be picked next.
         */
        function selectModel(row: PickerRow) {
            if (!row.model.supportedEfforts.length) {
                pick({
                    row,
                    effort: selectedEffort,
                });
                return;
            }
            const effort = readEffectiveEffort({
                model: row.model,
                effort: selectedEffort,
            });
            updateState({
                effortIndex: Math.max(
                    0,
                    row.model.supportedEfforts.findIndex((supported) => supported === effort),
                ),
            });
            emitModelChange({
                row,
                /** Keeps the effort the previous model ran at, when the new one supports it. */
                effort: selectedEffort,
                speedTier: selection.speedTier,
                isUltracodeEnabled: selection.isUltracodeEnabled,
            });
            focusSearch();
        }

        function focusSearch() {
            requestAnimationFrame(() => {
                host.shadowRoot.querySelector('input')?.focus();
            });
        }

        function scrollHighlightedIntoView() {
            requestAnimationFrame(() => {
                host.shadowRoot.querySelector('[data-highlighted]')?.scrollIntoView({
                    block: 'nearest',
                });
            });
        }

        function handleKeydown(event: KeyboardEvent) {
            /** A focused button handles its own Enter, which must not also pick a model. */
            if (
                event.isComposing ||
                state.customProviderForm ||
                event.composedPath()[0] instanceof HTMLButtonElement
            ) {
                return;
            }
            const direction =
                event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : undefined;

            if (check.isNumber(state.effortIndex)) {
                if (direction) {
                    event.preventDefault();
                    updateState({
                        effortIndex: Math.max(
                            0,
                            Math.min(efforts.length - 1, state.effortIndex + direction),
                        ),
                    });
                } else if (event.key === 'ArrowLeft') {
                    event.preventDefault();
                    updateState({
                        effortIndex: undefined,
                    });
                } else if (event.key === 'Enter') {
                    const effort = efforts[state.effortIndex];
                    if (selectedRow && effort) {
                        event.preventDefault();
                        event.stopPropagation();
                        pick({
                            row: selectedRow,
                            effort,
                        });
                    }
                }
                return;
            }

            if (direction) {
                event.preventDefault();
                updateState({
                    highlightedIndex: Math.max(
                        0,
                        Math.min(highlightCount - 1, state.highlightedIndex + direction),
                    ),
                });
                scrollHighlightedIntoView();
            } else if (event.key === 'ArrowRight' && efforts.length) {
                event.preventDefault();
                updateState({
                    effortIndex: Math.max(
                        0,
                        efforts.findIndex((effort) => effort === selectedEffort),
                    ),
                });
            } else if (
                event.key === 'Enter' &&
                hasOlderToggle &&
                state.highlightedIndex === rows.length
            ) {
                event.preventDefault();
                event.stopPropagation();
                toggleOlderModels();
            } else if (event.key === 'Enter' && highlightedRow) {
                event.preventDefault();
                event.stopPropagation();
                selectModel(highlightedRow);
            }
        }

        function renderFavoriteButton(row: PickerRow) {
            const isFavorite = state.favoriteModels.includes(row.key);
            return html`
                <button
                    type="button"
                    tabindex="-1"
                    class=${isFavorite ? 'favorite-button favorite' : 'favorite-button'}
                    aria-label=${isFavorite
                        ? `Remove star from ${row.model.name}`
                        : `Star ${row.model.name}`}
                    aria-pressed=${isFavorite}
                    ${listen('click', async (event) => {
                        /** Keeps the row under the star from picking its model. */
                        event.stopPropagation();
                        focusSearch();
                        updateState({
                            favoriteModels: readFavoriteModels(
                                await favoriteSaves.add(() => {
                                    return saveFavoriteModel({
                                        rowKey: row.key,
                                        isFavorite: !isFavorite,
                                    });
                                }),
                            ),
                        });
                    })}
                >
                    <${ViraIcon.assign({
                        icon: starIcon,
                    })}></${ViraIcon}>
                </button>
            `;
        }

        /** The models column, and the efforts column when the model has efforts. */
        function renderModelColumns() {
            return html`
                <div class="column models-column">
                    <div class="column-header search">
                        <${ViraIcon.assign({
                            icon: searchIcon,
                        })}></${ViraIcon}>
                        <input
                            type="text"
                            placeholder="Search models..."
                            autocomplete="off"
                            spellcheck="false"
                            .value=${state.query}
                            ${listen('input', (event) => {
                                updateState({
                                    query: extractEventTarget(event, HTMLInputElement).value,
                                    highlightedIndex: 0,
                                    effortIndex: undefined,
                                });
                            })}
                        />
                        ${cliUpdate
                            ? html`
                                  <button
                                      type="button"
                                      class=${cliUpdate.errorMessage
                                          ? 'header-button failed'
                                          : 'header-button'}
                                      aria-disabled=${cliUpdate.isUpdating}
                                      aria-label=${`Update ${providerLabels[cliUpdate.provider]}`}
                                      ${tooltip(
                                          [
                                              cliUpdate.isUpdating
                                                  ? `Updating ${providerLabels[cliUpdate.provider]} to ${cliUpdate.latestVersion}…`
                                                  : `Update ${providerLabels[cliUpdate.provider]} to ${cliUpdate.latestVersion}.`,
                                              `${cliUpdate.installedVersion} is installed.`,
                                              cliUpdate.errorMessage &&
                                                  `The last update failed: ${cliUpdate.errorMessage}`,
                                          ]
                                              .filter(check.isTruthy)
                                              .join(' '),
                                      )}
                                      ${listen('click', async () => {
                                          if (cliUpdate.isUpdating) {
                                              return;
                                          }
                                          await buildClient.call('runCliUpdate', {
                                              provider: cliUpdate.provider,
                                          });
                                      })}
                                  >
                                      <${ViraIcon.assign({
                                          icon: cliUpdate.isUpdating ? loaderIcon : downloadIcon,
                                      })}></${ViraIcon}>
                                  </button>
                              `
                            : nothing}
                        ${editableCustomProvider
                            ? html`
                                  <button
                                      type="button"
                                      class="header-button"
                                      aria-label=${`Edit ${editableCustomProvider.name}`}
                                      ${tooltip(`Edit ${editableCustomProvider.name}`)}
                                      ${listen('click', () => {
                                          updateState({
                                              customProviderForm: {
                                                  customProvider: editableCustomProvider,
                                              },
                                          });
                                      })}
                                  >
                                      <${ViraIcon.assign({
                                          icon: pencilIcon,
                                      })}></${ViraIcon}>
                                  </button>
                              `
                            : nothing}
                    </div>
                    ${rows.length
                        ? html`
                              <div class="list" role="listbox">
                                  ${rows.map((row, index) => {
                                      return html`
                                          <${row.key === selectedRow?.key
                                              ? selectedMenuItem
                                              : unselectedMenuItem}
                                              ?data-highlighted=${index ===
                                                  state.highlightedIndex &&
                                              !check.isNumber(state.effortIndex)}
                                              ${guard([row.model.description], () => {
                                                  return row.model.description
                                                      ? tooltip(row.model.description)
                                                      : nothing;
                                              })}
                                              ${listen('click', () => {
                                                  selectModel(row);
                                              })}
                                              ${listen('mousemove', () => {
                                                  highlightRow(index);
                                              })}
                                          >
                                              <span class="option-row">
                                                  <span class="option-label">
                                                      ${row.model.name}${query
                                                          ? html`
                                                                <span class="option-provider">
                                                                    ${readProviderLabel(
                                                                        row.provider,
                                                                        findCustomProvider(
                                                                            row.customProviderId,
                                                                        ),
                                                                    )}
                                                                </span>
                                                            `
                                                          : nothing}
                                                  </span>
                                                  ${renderFavoriteButton(row)}
                                              </span>
                                          </${ViraMenuItem}>
                                      `;
                                  })}
                                  ${hasOlderToggle
                                      ? html`
                                            <${unselectedMenuItem}
                                                class="older-toggle"
                                                aria-expanded=${state.showsOlderModels}
                                                ?data-highlighted=${state.highlightedIndex ===
                                                    rows.length &&
                                                !check.isNumber(state.effortIndex)}
                                                ${listen('click', toggleOlderModels)}
                                                ${listen('mousemove', () => {
                                                    highlightRow(rows.length);
                                                })}
                                            >
                                                ${state.showsOlderModels
                                                    ? 'Hide older models'
                                                    : 'Show older models'}
                                            </${ViraMenuItem}>
                                        `
                                      : nothing}
                              </div>
                          `
                        : html`
                              <div class="empty">${emptyLabel}</div>
                          `}
                </div>
                ${efforts.length && selectedRow
                    ? html`
                          <div class="column efforts-column" aria-label="Reasoning">
                              <div class="column-header">
                                  <span>Reasoning</span>
                                  <span>${selectedRow.model.name}</span>
                              </div>
                              <div class="list" role="listbox">
                                  ${efforts.map((effort, index) => {
                                      return html`
                                          <${effort === selectedEffort
                                              ? selectedMenuItem
                                              : unselectedMenuItem}
                                              ?data-highlighted=${index === state.effortIndex}
                                              ${listen('click', () => {
                                                  pick({
                                                      row: selectedRow,
                                                      effort,
                                                  });
                                              })}
                                          >
                                              ${reasoningEffortLabels[effort]}
                                          </${ViraMenuItem}>
                                      `;
                                  })}
                              </div>
                          </div>
                      `
                    : nothing}
            `;
        }

        return html`
            <${VirAiChatChipMenu.assign({
                isMobile: !!inputs.isMobile,
                menuTitle: 'Model',
                /**
                 * Forced open while the custom provider form shows, so a click outside, Escape, or
                 * switching apps to copy an API key doesn't throw away what was typed. Its buttons and
                 * the rail leave it.
                 */
                isForcedOpen: !!state.customProviderForm,
                useInsideFocus: true,
                isDisabled: inputs.isDisabled,
            })}
                ${listen(VirAiChatChipMenu.events.init, (event) => {
                    updateState({
                        menuControls: event.detail,
                    });
                })}
                ${listen(VirAiChatChipMenu.events.openChange, async (event) => {
                    updateState({
                        isOpen: event.detail,
                        hasOpened: state.hasOpened || event.detail,
                        query: '',
                        railSource: undefined,
                        customProviderForm: undefined,
                        highlightedIndex: 0,
                        pickedSelection: undefined,
                        showsOlderModels: false,
                        effortIndex: undefined,
                        checkProblem: undefined,
                        speedTierCheck: undefined,
                    });
                    if (event.detail) {
                        focusSearch();
                        updateState({
                            favoriteModels: readFavoriteModels(
                                await fetchApi(settingsEndpoint, HttpMethod.Get),
                            ),
                        });
                    }
                })}
            >
                <span
                    class="model-button ${state.isOpen ? 'open' : ''}"
                    slot=${VirAiChatChipMenu.slotNames['vir-ai-chat-chip-menu-trigger']}
                    aria-label=${[
                        modelName,
                        selectedEffort && reasoningEffortLabels[selectedEffort],
                        selectedSpeedTier?.name,
                    ]
                        .filter(check.isTruthy)
                        .join(' ')}
                >
                    ${selectedLogoDataUrl
                        ? html`
                              <img class="logo" src=${selectedLogoDataUrl} alt="" />
                          `
                        : html`
                              <${ViraIcon.assign({
                                  icon: providerIcons[selection.provider],
                              })}></${ViraIcon}>
                          `}
                    <span class="model-label" part="label">
                        ${modelName}${selectedEffort
                            ? ` ${reasoningEffortLabels[selectedEffort]}`
                            : ''}
                    </span>
                    ${selectedSpeedTier
                        ? html`
                              <${ViraIcon.assign({
                                  icon: zapIcon,
                              })}
                                  class=${selectedSpeedTierProblem ? 'zap unavailable' : 'zap'}
                                  ${selectedSpeedTierProblem
                                      ? tooltip(selectedSpeedTierProblem)
                                      : nothing}
                              ></${ViraIcon}>
                          `
                        : nothing}
                </span>
                ${state.isOpen
                    ? html`
                          <div
                              class="popover"
                              slot=${VirAiChatChipMenu.slotNames['vir-ai-chat-chip-menu-menu']}
                              role="dialog"
                              ${listen('keydown', handleKeydown)}
                          >
                              <div class="columns">
                                  <div class="rail" aria-label="Providers">
                                      ${sources.map((source) => {
                                          const isActive =
                                              !state.customProviderForm &&
                                              toSourceKey(source) === toSourceKey(activeSource);
                                          const customProvider = findCustomProvider(
                                              source.customProviderId,
                                          );
                                          const label = readProviderLabel(
                                              source.provider,
                                              customProvider,
                                          );
                                          const logoDataUrl = customProvider?.logoDataUrl;
                                          return html`
                                              <button
                                                  type="button"
                                                  class=${isActive && !query
                                                      ? 'rail-button active'
                                                      : 'rail-button'}
                                                  ${guard([label], () => tooltip(label))}
                                                  aria-label=${label}
                                                  aria-pressed=${isActive}
                                                  ${listen('click', () => {
                                                      updateState({
                                                          railSource: source,
                                                          customProviderForm: undefined,
                                                          highlightedIndex: 0,
                                                          showsOlderModels: false,
                                                          effortIndex: undefined,
                                                      });
                                                      focusSearch();
                                                  })}
                                              >
                                                  ${logoDataUrl
                                                      ? html`
                                                            <img
                                                                class="logo"
                                                                src=${logoDataUrl}
                                                                alt=""
                                                            />
                                                        `
                                                      : html`
                                                            <${ViraIcon.assign({
                                                                icon: railProviderIcons[
                                                                    source.provider
                                                                ],
                                                            })}></${ViraIcon}>
                                                        `}
                                              </button>
                                          `;
                                      })}
                                      ${isAdminLoggedIn()
                                          ? html`
                                                <button
                                                    type="button"
                                                    class=${state.customProviderForm &&
                                                    !state.customProviderForm.customProvider
                                                        ? 'rail-button add active'
                                                        : 'rail-button add'}
                                                    ${tooltip('Add a custom provider')}
                                                    aria-label="Add a custom provider"
                                                    ${listen('click', () => {
                                                        updateState({
                                                            customProviderForm: {
                                                                customProvider: undefined,
                                                            },
                                                        });
                                                    })}
                                                >
                                                    <${ViraIcon.assign({
                                                        icon: plusIcon,
                                                    })}></${ViraIcon}>
                                                </button>
                                            `
                                          : nothing}
                                  </div>
                                  ${state.customProviderForm
                                      ? html`
                                            <div
                                                class="column form-column"
                                                aria-label="Custom provider"
                                            >
                                                <div class="column-header">
                                                    <span>
                                                        ${state.customProviderForm.customProvider
                                                            ? `Edit ${state.customProviderForm.customProvider.name}`
                                                            : 'Add a custom provider'}
                                                    </span>
                                                </div>
                                                <${VirAiChatCustomProviderForm.assign({
                                                    customProvider:
                                                        state.customProviderForm.customProvider,
                                                })}
                                                    ${listen(
                                                        VirAiChatCustomProviderForm.events.saved,
                                                        (event) => {
                                                            updateState({
                                                                customProviderForm: undefined,
                                                                railSource: {
                                                                    provider: AiProvider.Custom,
                                                                    customProviderId:
                                                                        event.detail.id,
                                                                },
                                                                highlightedIndex: 0,
                                                                effortIndex: undefined,
                                                            });
                                                            focusSearch();
                                                        },
                                                    )}
                                                    ${listen(
                                                        VirAiChatCustomProviderForm.events.deleted,
                                                        () => {
                                                            updateState({
                                                                customProviderForm: undefined,
                                                                railSource: undefined,
                                                            });
                                                            focusSearch();
                                                        },
                                                    )}
                                                    ${listen(
                                                        VirAiChatCustomProviderForm.events.cancel,
                                                        () => {
                                                            updateState({
                                                                customProviderForm: undefined,
                                                            });
                                                            focusSearch();
                                                        },
                                                    )}
                                                ></${VirAiChatCustomProviderForm}>
                                            </div>
                                        `
                                      : renderModelColumns()}
                              </div>
                              ${!state.customProviderForm &&
                              selectedRow &&
                              (speedTiers.length || supportsUltracode)
                                  ? html`
                                        <div class="speed">
                                            <span>${speedTiers.length ? 'Speed' : ''}</span>
                                            <div class="speed-controls">
                                                ${supportsUltracode
                                                    ? html`
                                                          <div class="segments">
                                                              <button
                                                                  type="button"
                                                                  class="segment"
                                                                  role="switch"
                                                                  aria-checked=${selection.isUltracodeEnabled}
                                                                  ${listen('click', () => {
                                                                      emitModelChange({
                                                                          row: selectedRow,
                                                                          effort: selection.effort,
                                                                          speedTier:
                                                                              selection.speedTier,
                                                                          isUltracodeEnabled:
                                                                              !selection.isUltracodeEnabled,
                                                                      });
                                                                  })}
                                                              >
                                                                  Ultracode
                                                              </button>
                                                          </div>
                                                      `
                                                    : nothing}
                                                ${speedTiers.length
                                                    ? html`
                                                          <div
                                                              class="segments"
                                                              role="radiogroup"
                                                              aria-label="Speed"
                                                          >
                                                              ${[
                                                                  {
                                                                      id: undefined,
                                                                      name: 'Standard',
                                                                  },
                                                                  ...speedTiers,
                                                              ].map((tier) => {
                                                                  const problem =
                                                                      speedTierProblems.find(
                                                                          (unavailable) => {
                                                                              return (
                                                                                  unavailable.tier
                                                                                      .id ===
                                                                                  tier.id
                                                                              );
                                                                          },
                                                                      )?.problem;
                                                                  const isBlocked =
                                                                      !!problem ||
                                                                      !!state.speedTierCheck ||
                                                                      (!!tier.id &&
                                                                          isSpeedTierCheckPending);
                                                                  return html`
                                                                      <button
                                                                          type="button"
                                                                          class="segment"
                                                                          role="radio"
                                                                          aria-checked=${tier.id ===
                                                                          selectedSpeedTier?.id}
                                                                          aria-disabled=${isBlocked}
                                                                          ${problem
                                                                              ? tooltip(problem)
                                                                              : nothing}
                                                                          ${listen(
                                                                              'click',
                                                                              async () => {
                                                                                  if (isBlocked) {
                                                                                      return;
                                                                                  }
                                                                                  await pickSpeedTier(
                                                                                      {
                                                                                          row: selectedRow,
                                                                                          speedTier:
                                                                                              tier.id,
                                                                                          isCheckSkipped:
                                                                                              tier.id ===
                                                                                              selectedSpeedTier?.id,
                                                                                      },
                                                                                  );
                                                                              },
                                                                          )}
                                                                      >
                                                                          ${tier.id
                                                                              ? html`
                                                                                    <${ViraIcon.assign(
                                                                                        {
                                                                                            icon: zapIcon,
                                                                                        },
                                                                                    )}
                                                                                        class="zap"
                                                                                    ></${ViraIcon}>
                                                                                `
                                                                              : nothing}
                                                                          ${tier.id &&
                                                                          state.speedTierCheck
                                                                              ?.speedTier ===
                                                                              tier.id
                                                                              ? 'Checking…'
                                                                              : tier.name}
                                                                      </button>
                                                                  `;
                                                              })}
                                                          </div>
                                                      `
                                                    : nothing}
                                                ${speedTierProblems
                                                    .filter(({tier}) => {
                                                        return (
                                                            state.checkProblem?.speedTier !==
                                                            tier.id
                                                        );
                                                    })
                                                    .map(({tier}) => {
                                                        return html`
                                                            <button
                                                                type="button"
                                                                class="retry"
                                                                ?disabled=${!!state.speedTierCheck}
                                                                ${listen('click', async () => {
                                                                    await pickSpeedTier({
                                                                        row: selectedRow,
                                                                        speedTier: tier.id,
                                                                        isCheckSkipped: false,
                                                                    });
                                                                })}
                                                            >
                                                                Try again
                                                            </button>
                                                        `;
                                                    })}
                                            </div>
                                        </div>
                                    `
                                  : nothing}
                          </div>
                      `
                    : nothing}
            </${VirAiChatChipMenu}>
        `;
    },
});
