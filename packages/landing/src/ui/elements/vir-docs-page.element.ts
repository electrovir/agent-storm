import {css, html} from 'element-vir';
import {getDocPackages} from '../../util/doc-packages.js';
import {getNpmPackageUrl, getPackageDocsUrl, siteUrls} from '../../util/site-urls.js';
import {defineLandingElement} from '../define-landing-element.js';
import {
    contentWidthCss,
    createSiteThemeClient,
    displayHeadingCss,
    siteColors,
    siteFonts,
    siteLinkCss,
} from '../styles/site-theme.js';
import {VirSiteFooter} from './vir-site-footer.element.js';
import {VirSiteHeader} from './vir-site-header.element.js';

export const VirDocsPage = defineLandingElement()({
    tagName: 'vir-docs-page',
    state() {
        return {
            themeClient: createSiteThemeClient(),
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

        main {
            display: flex;
            justify-content: center;
            flex-grow: 1;
            border-top: 1px solid ${siteColors.line};
        }

        .content {
            ${contentWidthCss};
            display: flex;
            flex-direction: column;
            gap: 32px;
            padding: 56px 0 64px;
        }

        h1 {
            ${displayHeadingCss};
            font-size: clamp(3.4rem, 6vw, 5.4rem);
        }

        h2,
        p {
            margin: 0;
        }

        .intro {
            max-width: 640px;
            color: ${siteColors.bodyText};
            font-size: clamp(1rem, 1.24vw, 1.2rem);
        }

        ul {
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
            gap: 20px;
            margin: 0;
            padding: 0;
            list-style: none;
        }

        li {
            display: flex;
            flex-direction: column;
            gap: 10px;
            border: 1px solid ${siteColors.line};
            border-radius: 6px;
            padding: 22px 24px;
            background: ${siteColors.paperShade};

            & h2 {
                font-family: ${siteFonts.mono};
                font-size: 1.125rem;
            }

            & p {
                flex-grow: 1;
                color: ${siteColors.bodyText};
            }
        }

        .links {
            display: flex;
            flex-wrap: wrap;
            gap: 8px 20px;
            font-weight: 650;
        }

        .more {
            color: ${siteColors.mutedText};
            font-size: 0.875rem;
        }
    `,
    cleanup({state}) {
        state.themeClient.destroy();
    },
    render({state}) {
        return html`
            <${VirSiteHeader.assign({
                themeClient: state.themeClient,
            })}></${VirSiteHeader}>
            <main>
                <div class="content">
                    <h1>Docs</h1>
                    <p class="intro">
                        API reference for each package Agent Storm publishes to npm. To install and
                        run the app itself, start with the setup guide.
                    </p>
                    <ul>
                        ${getDocPackages().map((docPackage) => {
                            return html`
                                <li>
                                    <h2>${docPackage.name}</h2>
                                    <p>${docPackage.description}</p>
                                    <div class="links">
                                        <a href=${getPackageDocsUrl(docPackage.dirName)}>
                                            API reference
                                        </a>
                                        <a href=${getNpmPackageUrl(docPackage.name)}>npm</a>
                                    </div>
                                </li>
                            `;
                        })}
                    </ul>
                    <p class="more"><a href=${siteUrls.readme}>Read the setup guide</a></p>
                </div>
            </main>
            <${VirSiteFooter}></${VirSiteFooter}>
        `;
    },
});
