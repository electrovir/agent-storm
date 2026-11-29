import {css, html} from 'element-vir';
import {
    LucideMenuIcon,
    PopoverAnchor,
    renderMenuItemEntries,
    ViraIcon,
    ViraLink,
    type ViraMenuItemEntry,
    ViraMenuTrigger,
    type ViraThemeClient,
    ViraThemeSwitcher,
} from 'vira';
import {siteUrls} from '../../util/site-urls.js';
import {defineLandingElement} from '../define-landing-element.js';
import {contentWidthCss, siteColors, siteLinkCss} from '../styles/site-theme.js';
import {brandCss, renderBrandLink} from './common/brand-link.js';

export const VirSiteHeader = defineLandingElement<{
    themeClient: ViraThemeClient;
}>()({
    tagName: 'vir-site-header',
    styles: css`
        :host {
            display: flex;
            justify-content: center;
        }

        ${siteLinkCss}
        ${brandCss}

        header {
            ${contentWidthCss};
            display: flex;
            align-items: center;
            justify-content: space-between;
            min-height: 76px;
        }

        nav {
            display: flex;
            align-items: center;
            gap: 30px;

            & a {
                font-weight: 650;
                text-decoration: none;
                white-space: nowrap;
            }
        }

        .github {
            border: 1px solid ${siteColors.line};
            border-radius: 6px;
            padding: 6px 15px;
        }

        ${ViraMenuTrigger} {
            display: none;
        }

        .menu-icon {
            display: flex;
            padding: 6px;

            & ${ViraIcon} {
                width: 24px;
            }
        }

        ${ViraLink} {
            font-weight: 650;
            text-decoration: none;
        }

        @media (max-width: 650px) {
            header {
                min-height: 62px;
            }

            nav {
                display: none;
            }

            ${ViraMenuTrigger} {
                display: block;
            }
        }
    `,
    render({inputs}) {
        return html`
            <header>
                ${renderBrandLink()}
                <nav aria-label="Main navigation">
                    <a href=${siteUrls.docs}>Docs</a>
                    <a class="github" href=${siteUrls.github}>GitHub</a>
                    <${ViraThemeSwitcher.assign({
                        themeClient: inputs.themeClient,
                    })}></${ViraThemeSwitcher}>
                </nav>
                <${ViraMenuTrigger.assign({
                    popoverAnchor: PopoverAnchor.Right,
                })}>
                    <div
                        class="menu-icon"
                        aria-label="Menu"
                        slot=${ViraMenuTrigger.slotNames['vira-menu-trigger-trigger']}
                    >
                        <${ViraIcon.assign({
                            icon: LucideMenuIcon,
                            fitContainer: true,
                        })}></${ViraIcon}>
                    </div>
                    ${renderMenuItemEntries([
                        ...[
                            {
                                text: 'Docs',
                                url: siteUrls.docs,
                            },
                            {
                                text: 'GitHub',
                                url: siteUrls.github,
                            },
                        ].map((menuLink): ViraMenuItemEntry => {
                            return {
                                hideIcon: true,
                                content: html`
                                    <${ViraLink.assign({
                                        link: {
                                            url: menuLink.url,
                                            newTab: false,
                                        },
                                        disableLinkStyles: true,
                                    })}>
                                        ${menuLink.text}
                                    </${ViraLink}>
                                `,
                            };
                        }),
                        {
                            hideIcon: true,
                            disablePointerStyles: true,
                            keepOpenAfterInteraction: true,
                            content: html`
                                <${ViraThemeSwitcher.assign({
                                    themeClient: inputs.themeClient,
                                })}></${ViraThemeSwitcher}>
                            `,
                        },
                    ])}
                </${ViraMenuTrigger}>
            </header>
        `;
    },
});
