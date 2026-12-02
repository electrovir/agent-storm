// cspell:words menlo

import {FontRole} from '@agent-storm/common';
import {fontFamilyVar, fontSizeVar} from '@agent-storm/core/frontend';

/**
 * The editor's own surface, unchanged code included. Light comes from the Vir Colors VS Code theme
 * (`editor.background`, `editor.foreground`) plus VS Code's built-in light default for line
 * numbers, which that theme leaves unset. Dark defers to the app around it, since a `transparent`
 * background and an inherited foreground track whatever the surrounding theme is doing.
 */
const editorColors: Readonly<
    Record<
        'light' | 'dark',
        Readonly<{
            background: string;
            foreground: string;
            lineNumber: string;
        }>
    >
> = {
    light: {
        background: '#fafafa',
        foreground: '#383a42',
        lineNumber: '#237893',
    },
    dark: {
        background: 'transparent',
        foreground: 'inherit',
        lineNumber: '#858585',
    },
};

export function editorSurfaceColors(isDark: boolean) {
    return isDark ? editorColors.dark : editorColors.light;
}

/**
 * `EditorView.theme` rules that give an editor the user's VS Code font and the Vir Colors surface.
 * Pass `{dark: isDark}` to `EditorView.theme` with them: that flag is what switches CodeMirror's
 * own base theme (gutter background, active line, fold markers) between its light and dark rules.
 */
export function editorSurfaceTheme(isDark: boolean) {
    return {
        '&': {
            height: '100%',
            fontSize: fontSizeVar({
                role: FontRole.Code,
                fallback: '10px',
            }).cssText,
            backgroundColor: editorSurfaceColors(isDark).background,
            color: editorSurfaceColors(isDark).foreground,
        },
        '.cm-scroller': {
            fontFamily: fontFamilyVar({
                role: FontRole.Code,
                fallback: 'Menlo, monospace',
            }).cssText,
        },
        /*
         * VS Code draws line numbers straight onto the editor background with no divider, where
         * CodeMirror's light base theme gives the gutter its own grey fill and a border.
         */
        '.cm-gutters': {
            backgroundColor: editorSurfaceColors(isDark).background,
            color: editorSurfaceColors(isDark).lineNumber,
            border: 'none',
        },
    };
}
