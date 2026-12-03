import {assertWrap} from '@augment-vir/assert';
import {css, html, listen} from 'element-vir';
import {
    LucideKeyRoundIcon,
    LucideMonitorSmartphoneIcon,
    LucidePauseIcon,
    LucidePlayIcon,
    ViraButton,
    ViraColorVariant,
    ViraEmphasis,
    ViraIcon,
    type ViraIconSvg,
    ViraSize,
    tooltip,
} from 'vira';
import {siteUrls} from '../../util/site-urls.js';
import {defineLandingElement} from '../define-landing-element.js';
import {
    contentWidthCss,
    createSiteThemeClient,
    displayHeadingCss,
    siteColors,
    siteFonts,
    siteLinkCss,
} from '../styles/site-theme.js';
import {VirInstallCommand} from './vir-install-command.element.js';
import {VirProductTour} from './vir-product-tour.element.js';
import {VirSiteFooter} from './vir-site-footer.element.js';
import {VirSiteHeader} from './vir-site-header.element.js';
import {VirStormArt} from './vir-storm-art.element.js';

enum PageSection {
    Install = 'install',
    Tour = 'tour',
}

const callouts: ReadonlyArray<
    Readonly<{
        icon: ViraIconSvg;
        title: string;
        description: string;
    }>
> = [
    {
        icon: LucideMonitorSmartphoneIcon,
        title: 'Works on your phone',
        description:
            'Open Agent Storm from your phone over your network. The layout fits small screens, so you can check on a thread, approve its next step, or send a new task away from your desk.',
    },
    {
        icon: LucideKeyRoundIcon,
        title: 'All your logins in one place',
        description:
            'Save as many Claude and Codex logins as you have, plan or API key. Choose which one each thread or folder uses, and see usage for each login separately.',
    },
];

const features: ReadonlyArray<
    Readonly<{
        title: string;
        description: string;
    }>
> = [
    {
        title: 'Shells for each thread',
        description:
            'Open a terminal in the thread’s working directory to run tests or check Git status alongside the conversation.',
    },
    {
        title: 'Permission controls',
        description:
            'Choose supervised mode when you want to approve commands and edits as the agent works.',
    },
    {
        title: 'Usage in view',
        description:
            'Open Usage to inspect spending by model and track plan limits across your coding sessions.',
    },
    {
        title: 'Bots on a schedule',
        description:
            'List bots in a repo’s config to run routine scripts on a schedule and call an AI only when the work needs one.',
    },
    {
        title: 'Review queues',
        description:
            'See the pull requests waiting on your review and open each one in its own review tab.',
    },
    {
        title: 'Diff tabs',
        description:
            'Open a folder’s diff to read every uncommitted change before you commit or open a pull request.',
    },
];

export const VirLandingPage = defineLandingElement()({
    tagName: 'vir-landing-page',
    state() {
        return {
            themeClient: createSiteThemeClient(),
            isStormPaused: false,
        };
    },
    styles: css`
        :host {
            display: flex;
            flex-direction: column;
            min-height: 100vh;
            color: ${siteColors.ink};
            background: ${siteColors.paper};
            font-family: ${siteFonts.body};
        }

        ${siteLinkCss}

        h1,
        h2 {
            ${displayHeadingCss};
        }

        h2 {
            font-size: clamp(2.7rem, 4.3vw, 4.2rem);
        }

        h3,
        p {
            margin: 0;
        }

        .section {
            display: flex;
            justify-content: center;

            & > * {
                ${contentWidthCss};
            }
        }

        .hero {
            position: relative;
            isolation: isolate;
            overflow: hidden;
            border-top: 1px solid ${siteColors.line};
            background: ${siteColors.stormSky};

            & ${VirStormArt} {
                position: absolute;
                z-index: -1;
                inset: 0 0 0 42%;
                width: auto;
            }
        }

        .hero-content {
            display: flex;
            align-items: center;
            min-height: clamp(470px, 39vw, 590px);
        }

        .intro {
            width: 52%;
            padding: 60px 0 68px;

            & h1 {
                font-size: clamp(4.5rem, 7.65vw, 7.7rem);
            }

            & p {
                max-width: 478px;
                margin: 24px 0 32px;
                color: ${siteColors.bodyText};
                font-size: clamp(1rem, 1.24vw, 1.2rem);
            }
        }

        .actions {
            display: flex;
            align-items: center;
            flex-wrap: wrap;
            gap: 24px;

            & a {
                font-weight: 650;
            }
        }

        .primary {
            padding: 12px 19px;
            border-radius: 5px;
            background: ${siteColors.ink};
            color: ${siteColors.paper};
            text-decoration: none;

            &:hover {
                background: ${siteColors.teal};
                text-decoration: none;
            }
        }

        .secondary {
            text-underline-offset: 0.28em;
        }

        .install-content {
            display: grid;
            grid-template-columns: 1fr 1fr;
            align-items: center;
            gap: 9%;
            padding: 64px 0;

            & h2 {
                margin-bottom: 18px;
            }

            & p {
                max-width: 540px;
                color: ${siteColors.bodyText};
            }

            & .more {
                margin-top: 12px;
                color: ${siteColors.mutedText};
                font-size: 0.875rem;
            }
        }

        .storm-controls {
            display: flex;
            justify-content: flex-end;
            padding-top: 6px;
        }

        .visually-hidden {
            position: absolute;
            width: 1px;
            height: 1px;
            overflow: hidden;
            clip-path: inset(50%);
            white-space: nowrap;
        }

        .install {
            border-bottom: 1px solid ${siteColors.line};
        }

        .callouts {
            border-bottom: 1px solid ${siteColors.line};
        }

        .callouts-content {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 9%;
            padding: 44px 0;
        }

        .callout {
            display: flex;
            align-items: start;
            gap: 18px;

            & ${ViraIcon} {
                flex-shrink: 0;
                width: 32px;
                height: 32px;
                color: ${siteColors.teal};
            }

            & h3 {
                margin-bottom: 7px;
                font-size: 1.375rem;
                letter-spacing: -0.025em;
            }

            & p {
                color: ${siteColors.bodyText};
            }
        }

        .tour-content {
            padding: 64px 0 52px;

            & h2 {
                margin-bottom: 32px;
            }
        }

        .disclosure {
            margin-top: 21px;
            color: ${siteColors.mutedText};
            font-size: 0.875rem;
        }

        .highlights {
            border-block: 1px solid ${siteColors.line};
            background: ${siteColors.paperShade};
        }

        .highlights-content {
            display: grid;
            grid-template-columns: 1.05fr repeat(3, 1fr);
            gap: 40px 4%;
            padding: 52px 0;

            & h2 {
                grid-row: span 2;
                font-size: 2.7rem;
            }

            & h3 {
                margin-bottom: 7px;
                font-size: 1.125rem;
                letter-spacing: -0.025em;
            }

            & p {
                color: ${siteColors.bodyText};
            }
        }

        main {
            flex-grow: 1;
        }

        @media (max-width: 850px) {
            .hero ${VirStormArt} {
                left: 47%;
            }

            .intro {
                width: 58%;
            }

            .install-content {
                gap: 5%;
            }

            .highlights-content {
                grid-template-columns: repeat(3, 1fr);
                gap: 24px;

                & h2 {
                    grid-column: 1 / -1;
                    grid-row: auto;
                }
            }
        }

        @media (max-width: 650px) {
            .hero ${VirStormArt} {
                inset: auto 0 0 0;
                height: 230px;
            }

            .hero-content {
                align-items: start;
                min-height: 0;
            }

            .intro {
                width: 100%;
                padding: 40px 0 228px;

                & h1 {
                    font-size: clamp(3rem, 15vw, 5.8rem);
                }

                & p {
                    max-width: 440px;
                    margin: 18px 0 22px;
                }
            }

            .actions {
                gap: 19px;
            }

            .install-content,
            .callouts-content,
            .highlights-content {
                grid-template-columns: 1fr;
            }

            .callouts-content {
                gap: 28px;
                padding: 34px 0;
            }

            .install-content {
                gap: 24px;
                padding: 43px 0;
            }

            .tour-content {
                padding: 39px 0;

                & h2 {
                    margin-bottom: 20px;
                    font-size: 2.7rem;
                }
            }

            .disclosure {
                font-size: 0.8rem;
            }

            .highlights-content {
                gap: 22px;
                padding: 32px 0;

                & h2 {
                    font-size: 2.65rem;
                }
            }
        }

        @media (max-width: 410px) {
            .actions {
                gap: 16px;
                font-size: 0.93rem;
            }

            .primary {
                padding: 11px 14px;
            }

            .intro {
                padding-bottom: 210px;
            }
        }

        @media (max-width: 370px) {
            .actions {
                gap: 12px;
            }
        }
    `,
    cleanup({state}) {
        state.themeClient.destroy();
    },
    render({host, state, updateState}) {
        /**
         * The sections live in this element's shadow root, where a plain `#install` link can't
         * reach them.
         */
        function renderSectionLink({
            section,
            className,
            text,
        }: Readonly<{
            section: PageSection;
            className: string;
            text: string;
        }>) {
            return html`
                <a
                    class=${className}
                    href=${`#${section}`}
                    ${listen('click', (event) => {
                        event.preventDefault();
                        assertWrap
                            .isDefined(
                                assertWrap.isDefined(host.shadowRoot).getElementById(section),
                            )
                            .scrollIntoView();
                    })}
                >
                    ${text}
                </a>
            `;
        }

        const stormToggleLabel = state.isStormPaused ? 'Play animation' : 'Pause animation';
        const stormToggleIcon = state.isStormPaused ? LucidePlayIcon : LucidePauseIcon;

        return html`
            <${VirSiteHeader.assign({
                themeClient: state.themeClient,
            })}></${VirSiteHeader}>
            <main>
                <section class="section hero">
                    <${VirStormArt.assign({
                        themeClient: state.themeClient,
                        isPaused: state.isStormPaused,
                    })}
                        aria-hidden="true"
                    ></${VirStormArt}>
                    <div class="hero-content">
                        <div class="intro">
                            <h1>
                                Every repo.
                                <br />
                                One workspace.
                            </h1>
                            <p>
                                Keep your Claude and Codex threads, shells, and code changes
                                together as you move between projects. Agent Storm runs on your
                                machine and opens in your browser, on your computer or your phone.
                            </p>
                            <div class="actions">
                                ${renderSectionLink({
                                    section: PageSection.Install,
                                    className: 'primary',
                                    text: 'Get Agent Storm',
                                })}
                                ${renderSectionLink({
                                    section: PageSection.Tour,
                                    className: 'secondary',
                                    text: 'Explore the workspace',
                                })}
                            </div>
                        </div>
                    </div>
                </section>
                <div class="section">
                    <div class="storm-controls">
                        <${ViraButton.assign({
                            icon: stormToggleIcon,
                            buttonSize: ViraSize.Small,
                            buttonEmphasis: ViraEmphasis.Subtle,
                            color: ViraColorVariant.Muted,
                        })}
                            ${tooltip(stormToggleLabel)}
                            ${listen('click', () => {
                                updateState({
                                    isStormPaused: !state.isStormPaused,
                                });
                            })}
                        >
                            <${ViraIcon.assign({
                                icon: stormToggleIcon,
                            })}></${ViraIcon}>
                            <span class="visually-hidden">${stormToggleLabel}</span>
                        </${ViraButton}>
                    </div>
                </div>
                <section class="section callouts">
                    <div class="callouts-content">
                        ${callouts.map((callout) => {
                            return html`
                                <div class="callout">
                                    <${ViraIcon.assign({
                                        icon: callout.icon,
                                        fitContainer: true,
                                    })}></${ViraIcon}>
                                    <div>
                                        <h3>${callout.title}</h3>
                                        <p>${callout.description}</p>
                                    </div>
                                </div>
                            `;
                        })}
                    </div>
                </section>
                <section class="section install" id=${PageSection.Install}>
                    <div class="install-content">
                        <div>
                            <h2>Run it locally.</h2>
                            <p>
                                With Node.js 22 or later installed, run this command in your
                                terminal. The first run installs Agent Storm under
                                <code>~/.agent-storm</code>
                                and keeps it up to date. Paste the sign-in secret it prints into
                                your browser. To use it from your phone, open the same port at your
                                computer’s network address.
                            </p>
                        </div>
                        <div>
                            <${VirInstallCommand}></${VirInstallCommand}>
                            <p class="more">
                                <a href=${siteUrls.readme}>Read the setup guide</a>
                            </p>
                        </div>
                    </div>
                </section>
                <section class="section" id=${PageSection.Tour}>
                    <div class="tour-content">
                        <h2>Inside the workspace</h2>
                        <${VirProductTour}></${VirProductTour}>
                        <p class="disclosure">
                            Captured in Agent Storm v0.10.0 with sample repositories and staged
                            conversations.
                        </p>
                    </div>
                </section>
                <section class="section highlights">
                    <div class="highlights-content">
                        <h2>At your fingertips</h2>
                        ${features.map((feature) => {
                            return html`
                                <div>
                                    <h3>${feature.title}</h3>
                                    <p>${feature.description}</p>
                                </div>
                            `;
                        })}
                    </div>
                </section>
            </main>
            <${VirSiteFooter}></${VirSiteFooter}>
        `;
    },
});
