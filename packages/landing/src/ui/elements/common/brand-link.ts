import {css, html} from 'element-vir';
import {getStaticFileUrl, siteUrls} from '../../../util/site-urls.js';

export const brandCss = css`
    .brand {
        display: flex;
        align-items: center;
        gap: 9px;
        font-size: 1.5rem;
        font-weight: 650;
        letter-spacing: -0.055em;
        text-decoration: none;
        white-space: nowrap;

        & img {
            width: 34px;
        }
    }

    @media (max-width: 650px) {
        .brand {
            font-size: 1.24rem;

            & img {
                width: 27px;
            }
        }
    }
`;

export function renderBrandLink() {
    return html`
        <a class="brand" href=${siteUrls.home}>
            <img src=${getStaticFileUrl('logo.svg')} alt="" />
            Agent Storm
        </a>
    `;
}
