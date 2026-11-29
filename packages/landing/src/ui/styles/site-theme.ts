import {camelCaseToKebabCase, getObjectTypedEntries, mapObjectValues} from '@augment-vir/common';
import {css, unsafeCSS} from 'element-vir';
import {defaultApplyThemeCallback, ViraThemeClient, ViraThemeSelection} from 'vira';

/** The theme a page is showing: the visitor's selection with `Auto` resolved. */
export type SiteTheme = Exclude<ViraThemeSelection, ViraThemeSelection.Auto>;

export const siteColorValues = {
    ink: {
        [ViraThemeSelection.Light]: '#102d41',
        [ViraThemeSelection.Dark]: '#e4eef0',
    },
    sky: {
        [ViraThemeSelection.Light]: '#a6e5f0',
        [ViraThemeSelection.Dark]: '#a6e5f0',
    },
    paper: {
        [ViraThemeSelection.Light]: '#f6f8f6',
        [ViraThemeSelection.Dark]: '#0d1c26',
    },
    paperShade: {
        [ViraThemeSelection.Light]: '#e9eff0',
        [ViraThemeSelection.Dark]: '#132634',
    },
    teal: {
        [ViraThemeSelection.Light]: '#0c6578',
        [ViraThemeSelection.Dark]: '#2bc0dc',
    },
    line: {
        [ViraThemeSelection.Light]: '#c7d4d5',
        [ViraThemeSelection.Dark]: '#2a4352',
    },
    mutedText: {
        [ViraThemeSelection.Light]: '#4b646f',
        [ViraThemeSelection.Dark]: '#93abb5',
    },
    bodyText: {
        [ViraThemeSelection.Light]: '#415964',
        [ViraThemeSelection.Dark]: '#b3c7ce',
    },
    stormSky: {
        [ViraThemeSelection.Light]: '#e3eef1',
        [ViraThemeSelection.Dark]: '#0f2533',
    },
    focus: {
        [ViraThemeSelection.Light]: '#008eaf',
        [ViraThemeSelection.Dark]: '#2bc0dc',
    },
    /** Background of the boxes that stay dark in both themes, like the install command. */
    terminal: {
        [ViraThemeSelection.Light]: '#102d41',
        [ViraThemeSelection.Dark]: '#06121a',
    },
} as const satisfies Record<string, Record<SiteTheme, string>>;

function getSiteColorVarName(colorName: string) {
    return `--site-${camelCaseToKebabCase(colorName)}`;
}

/** Follows the theme that {@link createSiteThemeClient} applies. */
export const siteColors = mapObjectValues(siteColorValues, (colorName) => {
    return unsafeCSS(`var(${getSiteColorVarName(colorName)})`);
});

async function applySiteTheme({useDarkTheme}: Readonly<{useDarkTheme: boolean}>) {
    const siteTheme = useDarkTheme ? ViraThemeSelection.Dark : ViraThemeSelection.Light;
    document.documentElement.style.colorScheme = siteTheme;
    getObjectTypedEntries(siteColorValues).forEach(
        ([
            colorName,
            values,
        ]) => {
            document.documentElement.style.setProperty(
                getSiteColorVarName(colorName),
                values[siteTheme],
            );
        },
    );
    /** The Vira theme switcher in the header draws with Vira's own colors. */
    await defaultApplyThemeCallback({
        useDarkTheme,
    });
}

/**
 * Applies the visitor's saved theme right away, so call it before the page's first render. Every
 * page shares one saved selection.
 */
export function createSiteThemeClient() {
    return new ViraThemeClient({
        applyTheme: applySiteTheme,
        storeName: 'agent-storm-site-theme',
    });
}

export const siteFonts = {
    /** Both families are loaded by `www-static/index.css`. */
    body: css`'Instrument Sans', Arial, sans-serif`,
    display: css`'Barlow Condensed', 'Arial Narrow', sans-serif`,
    mono: css`ui-monospace, monospace`,
};

/** Centers a section's content at the page's reading width. Its parent must center it. */
export const contentWidthCss = css`
    width: min(1344px, 90%);
`;

export const displayHeadingCss = css`
    margin: 0;
    font-family: ${siteFonts.display};
    font-weight: 700;
    letter-spacing: -0.025em;
`;

export const siteLinkCss = css`
    a {
        color: inherit;
        text-underline-offset: 0.23em;

        &:hover {
            text-decoration: underline;
        }
    }

    :focus-visible {
        outline: 3px solid ${siteColors.focus};
        outline-offset: 4px;
    }
`;
