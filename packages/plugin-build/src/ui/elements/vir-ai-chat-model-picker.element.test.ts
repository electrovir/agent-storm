import {assert, assertWrap, waitUntil} from '@augment-vir/assert';
import {DeferredPromise} from '@augment-vir/common';
import {describe, it, testWeb} from '@augment-vir/test';
import {html, listen} from 'element-vir';
import {ViraMenuItem} from 'vira';
import {AiProvider, AuthMethodKind, ReasoningEffort} from '../../build-api.js';
import {buildClient} from '../../util/build-client.js';
import {VirAiChatChipMenu} from './vir-ai-chat-chip-menu.element.js';
import {VirAiChatModelPicker, type ModelSelection} from './vir-ai-chat-model-picker.element.js';

function createModel(id: string) {
    return {
        id,
        name: id,
        description: '',
        isDefault: false,
        isLegacy: false,
        supportedEfforts: [
            ReasoningEffort.Low,
            ReasoningEffort.High,
        ],
        speedTiers: [
            {
                id: 'fast',
                name: 'Fast',
                description: '',
            },
        ],
        supportsUltracode: true,
    };
}

const responses: Readonly<Record<string, unknown>> = {
    listAuthMethods: {
        authMethods: [
            {
                id: 'login',
                name: 'Login',
                kind: AuthMethodKind.ClaudeApiKey,
            },
        ],
    },
    listModels: {
        models: [
            createModel('first'),
            createModel('second'),
        ],
    },
    listCustomProviders: {
        customProviders: [],
    },
    listCliUpdates: {
        cliUpdates: [],
    },
    listSpeedTierProblems: {
        speedTierProblems: [],
    },
};

/**
 * Opens a picker whose thread stays on `first`, as one does until the server applies a pick. Server
 * calls are answered here, and `checkSpeedTier` waits for `speedTierCheck`.
 */
async function withOpenPicker(
    run: (params: {
        clickModel: (name: string) => Promise<void>;
        clickEffort: (label: string) => Promise<void>;
        clickButton: (label: string) => Promise<void>;
        speedTierCheck: DeferredPromise<{problem: string}>;
        picks: ReadonlyArray<ModelSelection>;
    }) => Promise<void>,
) {
    const originalClient = {
        ...buildClient,
    };
    const originalFetch = globalThis.fetch;
    const speedTierCheck = new DeferredPromise<{problem: string}>();
    const picks: ModelSelection[] = [];
    Object.assign(buildClient, {
        call(call: string) {
            return call === 'checkSpeedTier'
                ? speedTierCheck.promise
                : Promise.resolve(responses[call]);
        },
        listen() {
            return () => Promise.resolve();
        },
        listenToReconnect() {
            return () => {};
        },
    });
    /** Opening the picker reads the favorite models, which these tests don't need. */
    globalThis.fetch = () => new Promise(() => {});

    try {
        const fixture = await testWeb.render(html`
            <${VirAiChatModelPicker.assign({
                provider: AiProvider.Claude,
                customProviderId: undefined,
                model: 'first',
                effort: undefined,
                speedTier: undefined,
                isUltracodeEnabled: false,
                authCandidateIds: {
                    [AiProvider.Claude]: ['login'],
                    [AiProvider.Codex]: [],
                    [AiProvider.Antigravity]: [],
                    [AiProvider.Custom]: [],
                },
                authScope: undefined,
                checksSpeedTier: true,
                threadId: undefined,
                isDisabled: false,
            })}
                ${listen(VirAiChatModelPicker.events.modelChange, (event) => {
                    picks.push(event.detail);
                })}
            ></${VirAiChatModelPicker}>
        `);
        assert.instanceOf(fixture, VirAiChatModelPicker);
        const {shadowRoot} = fixture;
        assertWrap.isDefined(shadowRoot.querySelector(VirAiChatChipMenu.tagName)).dispatchEvent(
            new VirAiChatChipMenu.events.openChange({
                detail: true,
            }),
        );

        async function click({selector, text}: Readonly<{selector: string; text: string}>) {
            const target = await waitUntil.isDefined(() => {
                return Array.from(shadowRoot.querySelectorAll(selector)).find((element) => {
                    return element.textContent.trim() === text;
                });
            });
            assert.instanceOf(target, HTMLElement);
            target.click();
        }

        await run({
            async clickModel(name) {
                await click({
                    selector: `.models-column ${ViraMenuItem.tagName}`,
                    text: name,
                });
            },
            async clickEffort(label) {
                await click({
                    selector: `.efforts-column ${ViraMenuItem.tagName}`,
                    text: label,
                });
            },
            async clickButton(label) {
                await click({
                    selector: '.speed button',
                    text: label,
                });
            },
            speedTierCheck,
            picks,
        });
    } finally {
        Object.assign(buildClient, originalClient);
        globalThis.fetch = originalFetch;
    }
}

describe(VirAiChatModelPicker.tagName, () => {
    it('keeps a new model pick when an effort is picked next', async () => {
        await withOpenPicker(async ({clickModel, clickEffort, picks}) => {
            await clickModel('second');
            await clickEffort('Low');

            assert.deepEquals(
                picks.map(({model, effort}) => {
                    return {
                        model,
                        effort,
                    };
                }),
                [
                    {
                        model: 'second',
                        effort: undefined,
                    },
                    {
                        model: 'second',
                        effort: ReasoningEffort.Low,
                    },
                ],
            );
        });
    });

    it('drops a speed tier check once something else is picked', async () => {
        await withOpenPicker(async ({clickButton, speedTierCheck, picks}) => {
            await clickButton('Fast');
            await clickButton('Ultracode');
            speedTierCheck.resolve({
                problem: '',
            });
            /** A tier button only reads as unblocked again once no check is pending. */
            await clickButton('Standard');

            assert.deepEquals(
                picks.map(({speedTier, isUltracodeEnabled}) => {
                    return {
                        speedTier,
                        isUltracodeEnabled,
                    };
                }),
                [
                    {
                        speedTier: undefined,
                        isUltracodeEnabled: true,
                    },
                    {
                        speedTier: undefined,
                        isUltracodeEnabled: true,
                    },
                ],
            );
        });
    });
});
