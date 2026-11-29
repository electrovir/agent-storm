import {css, html} from 'element-vir';
import {siteUrls} from '../../util/site-urls.js';
import {defineLandingElement} from '../define-landing-element.js';
import {contentWidthCss, siteColors, siteLinkCss} from '../styles/site-theme.js';
import {brandCss, renderBrandLink} from './common/brand-link.js';

export const VirSiteFooter = defineLandingElement()({
    tagName: 'vir-site-footer',
    styles: css`
        :host {
            display: flex;
            justify-content: center;
            border-top: 1px solid ${siteColors.line};
        }

        ${siteLinkCss}
        ${brandCss}

        footer {
            ${contentWidthCss};
            display: flex;
            align-items: center;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 12px 30px;
            min-height: 78px;
            padding: 12px 0;
            box-sizing: border-box;
        }

        nav {
            display: flex;
            flex-wrap: wrap;
            gap: 8px 24px;
            font-size: 0.875rem;
        }

        .license {
            color: ${siteColors.mutedText};
        }
    `,
    render() {
        return html`
            <footer>
                ${renderBrandLink()}
                <nav aria-label="Footer navigation">
                    <a href=${siteUrls.docs}>Docs</a>
                    <a href=${siteUrls.github}>GitHub</a>
                    <a href=${siteUrls.latestRelease}>Release notes</a>
                    <span class="license">MIT or CC0 licensed</span>
                </nav>
            </footer>
        `;
    },
});
