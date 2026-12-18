import {check} from '@augment-vir/assert';
import {extractExtension, type MaybePromise} from '@augment-vir/common';
import {HighlightStyle, syntaxHighlighting, type LanguageSupport} from '@codemirror/language';
import {type Extension} from '@codemirror/state';
import {tags} from '@lezer/highlight';

async function loadJavaScript() {
    return (await import('@codemirror/lang-javascript')).javascript();
}

async function loadTypeScript() {
    return (await import('@codemirror/lang-javascript')).javascript({
        typescript: true,
    });
}

async function loadCss() {
    return (await import('@codemirror/lang-css')).css();
}

async function loadHtml() {
    return (await import('@codemirror/lang-html')).html();
}

async function loadYaml() {
    return (await import('@codemirror/lang-yaml')).yaml();
}

/**
 * File extension (with its leading dot) to its grammar. Each loader imports its grammar on demand
 * to keep the initial editor bundle small.
 */
const languageLoaders: Readonly<Record<string, () => Promise<LanguageSupport>>> = {
    '.cjs': loadJavaScript,
    '.css': loadCss,
    '.cts': loadTypeScript,
    '.htm': loadHtml,
    '.html': loadHtml,
    '.js': loadJavaScript,
    async '.json'() {
        return (await import('@codemirror/lang-json')).json();
    },
    async '.jsx'() {
        return (await import('@codemirror/lang-javascript')).javascript({
            jsx: true,
        });
    },
    async '.md'() {
        return (await import('@codemirror/lang-markdown')).markdown();
    },
    '.mjs': loadJavaScript,
    '.mts': loadTypeScript,
    /** Local, so this one is a plain resolve rather than a network fetch. */
    async '.prisma'() {
        return (await import('./prisma-language.js')).prismaLanguageSupport;
    },
    async '.py'() {
        return (await import('@codemirror/lang-python')).python();
    },
    '.scss': loadCss,
    '.ts': loadTypeScript,
    async '.tsx'() {
        return (await import('@codemirror/lang-javascript')).javascript({
            jsx: true,
            typescript: true,
        });
    },
    '.yaml': loadYaml,
    '.yml': loadYaml,
};

/**
 * The Vir Colors VS Code theme's `tokenColors`, translated from TextMate scopes onto the Lezer tags
 * CodeMirror highlights by. Not a mechanical port — TextMate scopes are finer-grained than Lezer
 * tags, so where several scopes collapse onto one tag the more common language wins. Tags with no
 * entry inherit the editor's foreground, which is what the theme does for plain identifiers (its
 * `Variables` rule is commented out deliberately).
 *
 * Property names are one of those deliberate omissions. The theme's `Properties` rule scopes
 * `meta.function-call.arguments`, which VS Code's TypeScript grammar never emits — so properties
 * are plain foreground there, and mapping the rule onto `tags.propertyName` here would color every
 * `key:` red in a file VS Code leaves alone.
 *
 * Operators and punctuation are left out too. The theme gives them its own foreground color, which
 * the editor foreground already matches in light mode, while a hard-coded copy of it is nearly
 * invisible on the dark editor.
 */
const virColorsHighlightStyle = HighlightStyle.define([
    {
        tag: tags.comment,
        color: '#6C6',
        fontStyle: 'italic',
        fontWeight: '700',
    },
    /**
     * The theme's darker green is scoped to `comment.block.documentation`, which in VS Code means a
     * `/** *\/` block. Lezer has no such distinction — every `/* *\/` comment is a `blockComment`
     * and `docComment` is never produced by the JavaScript grammar — so the whole block-comment tag
     * takes the documentation color. In a codebase whose block comments are all JSDoc that lands on
     * VS Code's rendering; a plain `/* *\/` aside is the rare miss. Bold italic carries over from
     * the `comment` rule above, which is how VS Code resolves it too: font style and foreground are
     * matched independently, so the more specific rule setting only a color keeps the emphasis.
     */
    {
        tag: [
            tags.blockComment,
            tags.docComment,
        ],
        color: '#448C27',
    },
    {
        tag: tags.keyword,
        color: '#4B83CD',
    },
    {
        tag: [
            tags.controlKeyword,
            tags.moduleKeyword,
            tags.logicOperator,
        ],
        color: '#a626a4',
    },
    {
        tag: [
            tags.typeName,
            tags.typeOperator,
        ],
        color: '#7A3E9D',
    },
    {
        tag: [
            tags.className,
            tags.definition(tags.className),
        ],
        color: '#7A3E9D',
        fontWeight: '700',
    },
    {
        tag: [
            tags.function(tags.variableName),
            tags.function(tags.propertyName),
            tags.function(tags.definition(tags.variableName)),
            /**
             * Prisma's `@id` / `@@unique` attributes, which the VS Code extension scopes as
             * `entity.name.function` — the theme's methods rule, so they take the same blue.
             */
            tags.annotation,
        ],
        color: '#4078f2',
    },
    {
        tag: [
            tags.number,
            tags.bool,
            tags.atom,
            tags.self,
            tags.standard(tags.name),
        ],
        color: '#986801',
    },
    {
        tag: [
            tags.string,
            tags.special(tags.string),
        ],
        color: '#50a14f',
    },
    {
        tag: tags.escape,
        color: '#777777',
    },
    {
        tag: tags.regexp,
        color: '#4B83CD',
    },
    {
        tag: tags.character,
        color: '#AB6526',
    },
    {
        tag: tags.tagName,
        color: '#4B83CD',
    },
    {
        tag: tags.angleBracket,
        color: '#91B3E0',
    },
    {
        tag: tags.attributeName,
        color: '#91B3E0',
        fontStyle: 'italic',
    },
    {
        tag: [
            tags.invalid,
            tags.deleted,
        ],
        color: '#660000',
    },
    {
        tag: tags.heading,
        color: '#AA3731',
    },
    {
        tag: tags.strong,
        color: '#448C27',
        fontWeight: '700',
    },
    {
        tag: tags.emphasis,
        color: '#448C27',
        fontStyle: 'italic',
    },
    {
        tag: [
            tags.link,
            tags.url,
        ],
        color: '#4B83CD',
    },
    {
        tag: tags.list,
        color: '#4B83CD',
    },
    {
        tag: tags.quote,
        color: '#7A3E9D',
    },
    {
        tag: tags.monospace,
        color: '#AB6526',
    },
]);

const plainSyntaxExtensions: ReadonlyArray<Extension> = [
    syntaxHighlighting(virColorsHighlightStyle, {
        fallback: true,
    }),
];
const syntaxByLoader = new WeakMap<
    (typeof languageLoaders)[string],
    MaybePromise<ReadonlyArray<Extension>>
>();

/**
 * Editor extensions that color one file's contents. Only the first load of a grammar waits for its
 * import. An unrecognized extension gets the highlight style so the file renders as plain text.
 */
export function loadSyntaxExtensions(path: string) {
    const loadLanguage = languageLoaders[extractExtension(path).extension.toLowerCase()];
    if (!loadLanguage) {
        return plainSyntaxExtensions;
    }
    const cached = syntaxByLoader.get(loadLanguage);
    if (cached) {
        return cached;
    }
    const loading = loadLanguage().then(
        (support) => {
            const extensions = [
                ...plainSyntaxExtensions,
                support,
            ];
            syntaxByLoader.set(loadLanguage, extensions);
            return extensions;
        },
        () => {
            syntaxByLoader.delete(loadLanguage);
            return plainSyntaxExtensions;
        },
    );
    syntaxByLoader.set(loadLanguage, loading);
    return loading;
}

/** Gives each pending async prop update its own promise so switching away and back still settles it. */
export function loadSyntaxExtensionsForAsyncProp(path: string) {
    const syntax = loadSyntaxExtensions(path);
    return check.isPromise(syntax) ? syntax.catch(() => plainSyntaxExtensions) : syntax;
}
