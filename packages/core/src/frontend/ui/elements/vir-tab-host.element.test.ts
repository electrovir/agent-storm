import {assert, assertWrap} from '@augment-vir/assert';
import {mapObjectValues} from '@augment-vir/common';
import {describe, it, testWeb} from '@augment-vir/test';
import {html, keyed, listen, type HtmlInterpolation} from 'element-vir';
import {createTabLayout, findActiveTabId} from '../../util/tab-layout.js';
import {defineAppElement} from '../define-app-element.js';
import {VirTabHost} from './vir-tab-host.element.js';

function createLayout(tabIds: ReadonlyArray<string>) {
    return createTabLayout([
        tabIds.map((id) => {
            return {
                id,
                kind: 'test',
            };
        }),
    ]);
}

enum TestHost {
    Outer = 'outer',
    Inner = 'inner',
}

/** Each tab shows an input to focus, and the outer tab host's first tab also holds the inner one. */
const VirTestTabHosts = defineAppElement<{
    isHidden: boolean;
}>()({
    tagName: 'vir-test-tab-hosts',
    state() {
        return {
            [TestHost.Outer]: createLayout([
                'outer1',
                'outer2',
            ]),
            [TestHost.Inner]: createLayout([
                'inner1',
                'inner2',
                'inner3',
            ]),
        };
    },
    render({inputs, state, updateState}) {
        function renderHost(testHost: TestHost, extraContent: HtmlInterpolation) {
            const layout = state[testHost];
            const activeTabId = findActiveTabId(layout);
            return html`
                <${VirTabHost.assign({
                    layout,
                    tabs: mapObjectValues(layout.tabs, (tabId) => {
                        return {
                            label: tabId,
                            isAvailable: true,
                            menuEntries: [],
                        };
                    }),
                    newTabOptions: [],
                    isMobile: false,
                })}
                    ${listen(VirTabHost.events.layoutChanged, (event) => {
                        updateState({
                            [testHost]: event.detail,
                        });
                    })}
                >
                    ${keyed(
                        activeTabId,
                        html`
                            <div slot=${`tab-${activeTabId}`}>
                                <input id=${activeTabId} />
                                ${extraContent}
                            </div>
                        `,
                    )}
                </${VirTabHost}>
            `;
        }

        return html`
            <div ?hidden=${inputs.isHidden}>
                ${renderHost(
                    TestHost.Outer,
                    findActiveTabId(state[TestHost.Outer]) === 'outer1'
                        ? renderHost(TestHost.Inner, undefined)
                        : undefined,
                )}
            </div>
            <dialog><input id="dialog-input" /></dialog>
        `;
    },
});

type TestTabHosts = (typeof VirTestTabHosts)['InstanceType'];

function focusInput(element: TestTabHosts, inputId: string) {
    const input = assertWrap.instanceOf(
        element.shadowRoot.querySelector(`#${inputId}`),
        HTMLInputElement,
    );
    input.focus();
    assert.strictEquals(element.shadowRoot.activeElement, input);
}

/** Presses Cmd+Shift+] where a browser would: on the focused element, else on the body. */
async function switchRight(element: TestTabHosts) {
    const event = new KeyboardEvent('keydown', {
        code: 'BracketRight',
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        composed: true,
        cancelable: true,
    });
    (element.shadowRoot.activeElement || document.body).dispatchEvent(event);
    await element.updateComplete;
    return {
        isHandled: event.defaultPrevented,
        outer: findActiveTabId(element.instanceState[TestHost.Outer]),
        inner: findActiveTabId(element.instanceState[TestHost.Inner]),
    };
}

describe(VirTabHost.tagName, () => {
    it('keeps switching the nested tabs after a switch removes the focused content', async () => {
        const element = await testWeb.renderElement(VirTestTabHosts, {
            isHidden: false,
        });
        focusInput(element, 'inner1');
        assert.deepEquals(
            [
                await switchRight(element),
                await switchRight(element),
            ],
            [
                {
                    isHandled: true,
                    outer: 'outer1',
                    inner: 'inner2',
                },
                {
                    isHandled: true,
                    outer: 'outer1',
                    inner: 'inner3',
                },
            ],
        );
        testWeb.cleanupRender();
    });

    it('switches the outer tabs while focus is on no tab', async () => {
        const element = await testWeb.renderElement(VirTestTabHosts, {
            isHidden: false,
        });
        assert.deepEquals(await switchRight(element), {
            isHandled: true,
            outer: 'outer2',
            inner: 'inner1',
        });
        testWeb.cleanupRender();
    });

    it('leaves the keys alone while its tabs are hidden', async () => {
        const element = await testWeb.renderElement(VirTestTabHosts, {
            isHidden: true,
        });
        assert.isFalse((await switchRight(element)).isHandled);
        testWeb.cleanupRender();
    });

    it('leaves the keys alone while focus is in a modal', async () => {
        const element = await testWeb.renderElement(VirTestTabHosts, {
            isHidden: false,
        });
        assertWrap
            .instanceOf(element.shadowRoot.querySelector('dialog'), HTMLDialogElement)
            .showModal();
        focusInput(element, 'dialog-input');
        assert.isFalse((await switchRight(element)).isHandled);
        testWeb.cleanupRender();
    });
});
