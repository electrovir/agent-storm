import {assertWrap} from '@augment-vir/assert';
import {css, html, onDomCreated, onIntersect, onResize} from 'element-vir';
import {type ViraThemeClient} from 'vira';
import {defineLandingElement} from '../define-landing-element.js';
import {StormAnimation} from '../storm-art/storm-animation.js';
import {siteColors} from '../styles/site-theme.js';

export const VirStormArt = defineLandingElement<{
    themeClient: ViraThemeClient;
    isPaused: boolean;
}>()({
    tagName: 'vir-storm-art',
    state() {
        return {
            stormAnimation: undefined as StormAnimation | undefined,
        };
    },
    styles: css`
        :host {
            display: block;
            position: relative;
            overflow: hidden;
        }

        canvas {
            display: block;
            width: 100%;
            height: 100%;
        }

        :host::after {
            content: '';
            position: absolute;
            inset: 0;
            background: linear-gradient(90deg, ${siteColors.stormSky}, transparent 16%);
        }

        @media (max-width: 650px) {
            :host::after {
                background: linear-gradient(${siteColors.stormSky}, transparent 20%);
            }
        }
    `,
    cleanup({state}) {
        state.stormAnimation?.destroy();
    },
    render({state, inputs, updateState}) {
        state.stormAnimation?.setIsPaused(inputs.isPaused);

        return html`
            <canvas
                ${onDomCreated((element) => {
                    updateState({
                        stormAnimation: new StormAnimation({
                            canvas: assertWrap.instanceOf(element, HTMLCanvasElement),
                            themeClient: inputs.themeClient,
                            revolutionDuration: {
                                minutes: 10,
                            },
                        }),
                    });
                })}
                ${onResize(({contentRect}) => {
                    state.stormAnimation?.resize({
                        width: contentRect.width,
                        height: contentRect.height,
                    });
                })}
                ${onIntersect({}, ({entry}) => {
                    state.stormAnimation?.setIsVisible(entry.isIntersecting);
                })}
            ></canvas>
        `;
    },
});
