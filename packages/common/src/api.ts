// cspell:words forgejo, gitea, numstat, unstages

import {getObjectTypedKeys} from '@augment-vir/common';
import {defineApi, defineEndpoint, defineWebSocket, HttpMethod, HttpStatus} from '@rest-vir/api';
import {
    defineShape,
    enumShape,
    exactShape,
    intersectShape,
    nullableShape,
    optionalShape,
    partialShape,
    pickShape,
    recordShape,
    unionShape,
    unknownShape,
} from 'object-shape-tester';
import {
    mapSchemaToShape,
    type FromSchemaDefaultOptions,
    type JSONSchema,
    type SchemaShapeToType,
} from 'schema-vir';
import {
    authLoginEndpoint,
    authLogoutEndpoint,
    authSetupEndpoint,
    authStatusEndpoint,
    changePasswordEndpoint,
    createUserEndpoint,
    deleteUserEndpoint,
    publicUserShape,
    resetUserPasswordEndpoint,
    updateUserEndpoint,
    usersEndpoint,
} from './auth-api.js';
import {
    DiffLayout,
    DiffView,
    ForgeType,
    GitDiffSide,
    GitHubCheckState,
    GitHubPrState,
    GitHubReaction,
    GitHubReviewState,
    ManualReviewStatus,
    NotificationDelivery,
    PaneKind,
    PaneStatus,
    PrReviewNotReadyReason,
    PrStatus,
    SidebarGrouping,
    SidebarSorting,
    SplitDirection,
    WatchModeStatus,
} from './enums.js';
import {UserIdShape} from './generated/shapes.gen.js';
import {awaitedReviewersShape} from './github-pr-status.js';
import {notificationShape} from './notifications.js';
import {definePluginApi} from './plugin-api-definition.js';
import {
    FolderSettingsApproval,
    FolderSettingsDecision,
    FolderTrustDecision,
    PluginDecision,
    pluginsResponseShape,
    pluginTurnedOffShape,
} from './plugins.js';

const stringMessageShape = defineShape('');

/**
 * Client → host messages on the `/pty` socket are raw keystroke / paste data written directly to
 * the pty, `{resize: {cols, rows}}` carrying the xterm viewport's current dimensions (the host
 * pushes those through to `node-pty` so the spawned shell wraps at the right column), or `{colors}`
 * carrying the terminal palette after a light ↔ dark flip — same values as the `foreground` /
 * `background` search params, re-sent because the socket outlives a theme change.
 */
const ptyClientMessageShape = defineShape(
    unionShape(
        '',
        {
            resize: {
                cols: 0,
                rows: 0,
            },
        },
        {
            colors: {
                foreground: '',
                background: '',
            },
        },
    ),
);

/**
 * The settings for each git forge, nested under `forges` in {@link settingsJsonSchema}. A complete
 * `Record` so a new {@link ForgeType} doesn't compile until someone decides its settings.
 *
 * Keys, and the matching `required` entries, are template literals so their types are plain
 * strings. Emitted declarations turn enum-keyed properties into string keys while an enum member in
 * `required` stays an enum type. json-schema-to-ts then no longer matches them, which makes every
 * forge optional in `Settings` for the packages that read this one's declarations.
 */
/* eslint-disable @typescript-eslint/no-unnecessary-template-expression -- the template literals change each key's type from the enum member to a plain string, which is their whole point. */
const forgeSettingsJsonSchemas = {
    [`${ForgeType.Github}`]: {
        type: 'object',
        additionalProperties: false,
        title: 'GitHub',
        properties: {
            disabledGitHubPolling: {
                type: 'boolean',
                default: false,
                title: 'Disable GitHub polling',
                description:
                    'When on, the sidebar skips `gh pr view` for every folder on each refresh sweep. Turn this on when GitHub is rate-limiting the account — the calls just 403 and the PR badges go stale anyway until the limit resets.',
            },
            /**
             * Extra bot logins, beside the built-in review bots in `github-raw-enums.ts`, whose PR
             * review threads watch mode works on without the viewer's 👍 and whose PRs count as
             * trusted authors.
             */
            trustedBotLogins: {
                type: 'array',
                default: [],
                title: 'Trusted bots',
                description:
                    'GitHub logins of bots to trust like repo collaborators, as GitHub shows them on a review comment (e.g. "my-bot"; a trailing "[bot]" is ignored). Watch mode acts on their review threads without your 👍. Copilot, Claude, and Codex are always trusted.',
                items: {
                    type: 'string',
                    title: 'Bot login',
                },
            },
        },
        required: [
            'disabledGitHubPolling',
            'trustedBotLogins',
        ],
    },
    [`${ForgeType.Gitea}`]: {
        type: 'object',
        additionalProperties: false,
        title: 'Gitea',
        properties: {},
    },
    [`${ForgeType.Forgejo}`]: {
        type: 'object',
        additionalProperties: false,
        title: 'Forgejo',
        properties: {},
    },
    [`${ForgeType.Gitlab}`]: {
        type: 'object',
        additionalProperties: false,
        title: 'GitLab',
        properties: {},
    },
} as const satisfies Record<ForgeType, JSONSchema>;
/* eslint-enable @typescript-eslint/no-unnecessary-template-expression */

/**
 * One font role's font. An empty family or a size of 0 leaves that part at the app's own font for
 * the role.
 */
const fontRoleJsonSchema = {
    type: 'object',
    additionalProperties: false,
    title: 'Font',
    properties: {
        family: {
            type: 'string',
            default: '',
            title: 'Font family',
        },
        size: {
            type: 'number',
            default: 0,
            title: 'Font size',
        },
    },
    required: [
        'family',
        'size',
    ],
} as const satisfies JSONSchema;

const notificationDeliveryJsonSchema = {
    type: 'string',
    enum: [
        NotificationDelivery.InApp,
        NotificationDelivery.Persistent,
        NotificationDelivery.Push,
    ],
    title: 'Delivery',
} as const satisfies JSONSchema;

/**
 * Single source of truth for the user's settings, saved to `~/.agent-storm/settings.json`. Defined
 * as a JSON Schema so:
 *
 * 1. The runtime shape (`settingsShape`) and the TypeScript `Settings` type are derived from it via
 *    `schema-vir` instead of being hand-written separately and drifting.
 * 2. The Settings modal builds its rows from this same schema — no parallel definition in the
 *    frontend.
 *
 * Only settings belong here. State the app records on its own (the repo list, GitHub polling
 * auto-disable) lives in the server's `state.json`.
 *
 * Schema-vir's `mapSchemaToShape` interprets union-type orderings (`['string', 'null']` vs
 * `['null', 'string']`) for default selection — the first arm's default wins.
 *
 * `additionalProperties` must stay `false` here: `mapSchemaToShape` throws outright on a schema
 * that defines both `properties` and a permissive `additionalProperties`.
 */
export const settingsJsonSchema = {
    type: 'object',
    additionalProperties: false,
    title: 'Agent Storm settings',
    properties: {
        postWorktreeCmd: {
            type: 'string',
            default: '',
            title: 'Post-worktree command',
            description:
                'Shell command run in each new worktree. A folder settings file or a per-folder command overrides it.',
        },
        /** Per-folder post-worktree commands, set from the Settings modal's Folders section. */
        folderPostWorktreeCmds: {
            type: 'array',
            default: [],
            title: 'Folder post-worktree commands',
            items: {
                type: 'object',
                additionalProperties: false,
                title: 'Folder post-worktree command',
                properties: {
                    folder: {
                        type: 'string',
                        title: 'Folder',
                    },
                    postWorktreeCmd: {
                        type: 'string',
                        title: 'Post-worktree command',
                    },
                },
                required: [
                    'folder',
                    'postWorktreeCmd',
                ],
            },
        },
        allowPlainCheckoutWorktrees: {
            type: 'boolean',
            default: false,
            title: 'Allow worktrees of plain checkouts',
            description:
                'Create worktrees beside a plain checkout. Otherwise, only worktree roots and their worktrees can create them.',
        },
        askToPushPrChanges: {
            type: 'boolean',
            default: true,
            title: 'Ask to commit and push to an open PR',
            description:
                'When an agent finishes changes in a worktree with an open PR, ask whether to commit and push them. Applies to chats you start and chats bots open in your sidebar, even when watch mode is on. Other bot chats, AI Review and AI Watch follow their own instructions.',
        },
        reviewSkill: {
            type: 'string',
            default: '',
            title: 'Default review skill',
            description:
                'Runs before opening a PR, for example `/review-branch local`. Leave blank to skip. Folder settings can override this.',
        },
        /** Per-folder review skills, set from the Settings modal's Folders section. */
        folderReviewSkills: {
            type: 'array',
            default: [],
            title: 'Folder review skills',
            items: {
                type: 'object',
                additionalProperties: false,
                title: 'Folder review skill',
                properties: {
                    folder: {
                        type: 'string',
                        title: 'Folder',
                    },
                    reviewSkill: {
                        type: 'string',
                        title: 'Review skill',
                    },
                },
                required: [
                    'folder',
                    'reviewSkill',
                ],
            },
        },
        /** The Review tab's settings. */
        review: {
            type: 'object',
            additionalProperties: false,
            title: 'Review',
            properties: {
                /** Run in each new review checkout of a repo with no `initCmd` of its own. */
                initCmd: {
                    type: 'string',
                    default: '',
                    title: 'Review init command',
                },
                repos: {
                    type: 'array',
                    default: [],
                    title: 'Per-repo review init commands',
                    items: {
                        type: 'object',
                        additionalProperties: false,
                        title: 'Repo review init command',
                        properties: {
                            owner: {
                                type: 'string',
                                title: 'Owner',
                            },
                            repoName: {
                                type: 'string',
                                title: 'Repo name',
                            },
                            initCmd: {
                                type: 'string',
                                title: 'Init command',
                            },
                        },
                        required: [
                            'owner',
                            'repoName',
                            'initCmd',
                        ],
                    },
                },
            },
            required: [
                'initCmd',
                'repos',
            ],
        },
        /**
         * Fonts for each of the four font roles (`interface`, `prompt`, `code`, `terminal`), set
         * from the Settings modal's Typography section. While `separateFonts` is off, the prompt
         * follows the interface font and the terminal follows the code font.
         */
        typography: {
            type: 'object',
            additionalProperties: false,
            title: 'Typography',
            properties: {
                separateFonts: {
                    type: 'boolean',
                    default: false,
                    title: 'Separate fonts',
                },
                fontSmoothing: {
                    type: 'boolean',
                    default: false,
                    title: 'Font smoothing',
                },
                interface: fontRoleJsonSchema,
                prompt: fontRoleJsonSchema,
                code: fontRoleJsonSchema,
                terminal: fontRoleJsonSchema,
            },
            required: [
                'separateFonts',
                'fontSmoothing',
                'interface',
                'prompt',
                'code',
                'terminal',
            ],
        },
        /**
         * Settings scoped to one git forge. Each forge gets its own shape rather than one shared
         * shape, because forges name and mark things differently (GitHub's `[bot]` login suffix is
         * GitHub's alone).
         */
        forges: {
            type: 'object',
            additionalProperties: false,
            title: 'Git forges',
            properties: forgeSettingsJsonSchemas,
            /* eslint-disable @typescript-eslint/no-unnecessary-template-expression -- plain string types to match the keys, see `forgeSettingsJsonSchemas`. */
            required: [
                `${ForgeType.Github}`,
                `${ForgeType.Gitea}`,
                `${ForgeType.Forgejo}`,
                `${ForgeType.Gitlab}`,
            ],
            /* eslint-enable @typescript-eslint/no-unnecessary-template-expression */
        },
        useWebgl: {
            type: 'boolean',
            default: true,
            title: 'Use WebGL terminal renderer',
            description:
                'Use GPU acceleration for terminals. Turn this off if rendering glitches. Changing it reloads the page.',
        },
        /**
         * Each plugin's own typed settings, by plugin id and then setting key. The server never
         * runs an external plugin's code, so it can't check these against the plugin's settings
         * definition. The frontend does that when it reads them, and a missing or invalid value is
         * the setting's default. Absent from `required` so older configs load.
         */
        pluginSettings: {
            type: 'object',
            default: {},
            title: 'Plugin settings',
            additionalProperties: {
                type: 'object',
                additionalProperties: true,
            },
        },
        /**
         * Same as `pluginSettings`, but each account has its own, so one account's choices never
         * change another's.
         */
        accountPluginSettings: {
            type: 'object',
            default: {},
            title: 'Account plugin settings',
            additionalProperties: {
                type: 'object',
                additionalProperties: true,
            },
        },
        /**
         * The user's own keyboard shortcuts, by shortcut action id and then by keyboard platform.
         * An action or platform left out uses the action's defaults. Like `pluginSettings`, the
         * frontend validates these when it reads them, since external plugins define the actions.
         * Absent from `required` so older configs load.
         */
        keyboardShortcuts: {
            type: 'object',
            default: {},
            title: 'Keyboard shortcuts',
            additionalProperties: {
                type: 'object',
                additionalProperties: true,
            },
        },
        /** Each account has its own value. */
        sidebarGrouping: {
            type: 'string',
            enum: [
                SidebarGrouping.Off,
                SidebarGrouping.Parent,
                SidebarGrouping.Manual,
            ],
            default: SidebarGrouping.Off,
            title: 'Sidebar grouping',
            description:
                'How the Build sidebar gathers folders under group headers. "parent" groups folders that share a parent folder; "manual" uses the groups made by dragging folders onto each other. Selectable from the filter icon next to the Add button in the sidebar.',
        },
        /** Written by dragging folders onto each other while `sidebarGrouping` is `manual`. */
        sidebarFolderGroups: {
            type: 'array',
            default: [],
            title: 'Sidebar folder groups',
            description:
                'The groups "manual" sidebar grouping shows, in order, each with the folder paths in it.',
            items: {
                type: 'object',
                additionalProperties: false,
                title: 'Sidebar folder group',
                properties: {
                    id: {
                        type: 'string',
                        title: 'Group id',
                    },
                    name: {
                        type: 'string',
                        title: 'Group name',
                    },
                    folders: {
                        type: 'array',
                        title: 'Folder paths',
                        items: {
                            type: 'string',
                        },
                    },
                },
                required: [
                    'id',
                    'name',
                    'folders',
                ],
            },
        },
        sidebarSorting: {
            type: 'string',
            enum: [
                SidebarSorting.Name,
                SidebarSorting.Date,
                SidebarSorting.Activity,
                SidebarSorting.Status,
                SidebarSorting.Manual,
            ],
            default: SidebarSorting.Name,
            title: 'Sidebar sorting',
            description:
                'How the sidebar orders folders and their threads. Folders follow it only while "sortSidebarFolders" is on, and are listed by name otherwise. "name" sorts alphabetically; "date" puts the most recently created repos and worktrees first; "activity" puts the ones you most recently typed into first; "status" puts the highest-precedence PR status ring first; "manual" uses the order you dragged folders and threads into. Selectable from the filter icon next to the Add button in the sidebar as well.',
        },
        /** Intentionally absent from `required` so configs written by older builds still load. */
        sortSidebarFolders: {
            type: 'boolean',
            default: false,
            title: 'Sort sidebar folders',
            description:
                'When on, "sidebarSorting" orders the sidebar\'s folders too, not just the threads in each. When off, folders are listed by name. Toggled from the filter icon next to the Add button in the sidebar.',
        },
        /**
         * Written by dragging a folder in the sidebar while `sidebarSorting` is `manual` and
         * `sortSidebarFolders` is on. Absent from `required` so older configs load.
         */
        sidebarFolderOrder: {
            type: 'array',
            default: [],
            title: 'Sidebar folder order',
            description:
                'Folder paths in the order "manual" sidebar sorting lists them. Folders missing from it go last. Set by dragging folders in the sidebar.',
            items: {
                type: 'string',
            },
        },
        /** Same as `sidebarFolderOrder`, for the threads within each folder. */
        sidebarThreadOrder: {
            type: 'array',
            default: [],
            title: 'Sidebar thread order',
            description:
                'Thread ids in the order "manual" sidebar sorting lists them within each folder. Threads missing from it go first. Set by dragging threads in the sidebar.',
            items: {
                type: 'string',
            },
        },
        /**
         * Sticky Diff pane layout, written by that pane's own split/inline toggle so the choice
         * outlives a reload. Absent from `required` so older configs load; missing reads as
         * `undefined`, which the pane treats the same as `auto`.
         */
        diffLayout: {
            type: 'string',
            enum: [
                DiffLayout.Auto,
                DiffLayout.Split,
                DiffLayout.Inline,
            ],
            default: DiffLayout.Auto,
            title: 'Diff layout',
            description: 'Auto shows changes inline on phones and side by side elsewhere.',
        },
        /**
         * Sticky companion to `diffLayout`, written by the Diff pane's whitespace button. Lines
         * that differ only in whitespace are shown as unchanged, the way `git diff -w` does.
         */
        diffHideWhitespace: {
            type: 'boolean',
            default: true,
            title: 'Hide whitespace changes',
            description: 'Treat lines that differ only in spacing as unchanged.',
        },
        /** Sticky companion to `diffLayout`, written by the Diff pane's collapse button. */
        diffCollapseUnchanged: {
            type: 'boolean',
            default: true,
            title: 'Collapse unchanged lines',
            description: 'Fold long stretches of unchanged code between edits.',
        },
        /**
         * Sticky companion to `diffLayout`, written by the Diff pane's wrap button. Unset wraps
         * everywhere but on a phone.
         */
        diffSoftWrap: {
            type: 'boolean',
            default: true,
            title: 'Wrap long lines',
            description: 'Turn off to scroll horizontally within each file.',
        },
        /** Sticky companion to `diffLayout`, written by the Diff pane's AI explanations button. */
        diffHideAiExplanations: {
            type: 'boolean',
            default: false,
            title: 'Hide AI explanations',
            description: 'Hide the explanation beside each file in manual reviews.',
        },
        /**
         * When on, the sidebar hides standalone repos that haven't been activated within the last 7
         * days (and have no running panes). Worktree-roots and their children are always shown
         * regardless of recency. Toggled from the filter icon's dropdown in the sidebar.
         *
         * Each account has its own value, kept in the users database rather than the settings file:
         * `/settings` answers with the requesting account's value and saves theirs from it.
         *
         * Intentionally absent from `required` so older configs without the field load fine — a
         * missing value reads as `undefined` which is falsy, matching the `false` default.
         */
        onlyShowRecent: {
            type: 'boolean',
            default: false,
            title: 'Hide inactive repos',
            description:
                'When on, hide standalone repos with no activity in the last 7 days (and no running panes). Worktrees are always shown. Each account has its own value.',
        },
        /**
         * When on, the backend skips the periodic comparison between the local agent-storm checkout
         * and its upstream `dev` branch, and the sidebar never surfaces the "pull to update"
         * banner. Intentionally absent from `required` so older configs without the field still
         * load — a missing value reads as `undefined`, matching the `false` default (checks
         * enabled).
         */
        disableUpdateCheck: {
            type: 'boolean',
            default: false,
            title: 'Disable update checks',
            description:
                "When on, Agent Storm stops checking GitHub for new commits on the dev branch and hides the sidebar's update banner.",
        },
        /** Intentionally absent from `required` so configs written by older builds still load. */
        enableDebugLogs: {
            type: 'boolean',
            default: false,
            title: 'Debug logging',
            description:
                "When on, the app records detailed traces of UI behavior (such as tab selection) and the GitHub rate-limit cost of every `gh` call to the server's debug log, under `agent-storm-debug-logs` in the system temp directory, or in the data folder's `tmp` folder on Linux. Entries older than a day are deleted.",
        },
        /** Intentionally absent from `required` so configs written by older builds still load. */
        disableAutoWatchMode: {
            type: 'boolean',
            default: false,
            title: 'Disable automatic watch mode',
            description: 'Start watch mode only when you turn it on for a pull request.',
        },
        /** Intentionally absent from `required` so configs written by older builds still load. */
        disableAutoManualReview: {
            type: 'boolean',
            default: false,
            title: 'Disable automatic manual reviews',
            description:
                'Start reviews only when you select Start Manual Review, even after new commits or review requests.',
        },
        /**
         * Path to a TLS certificate, paired with the key file of the same name — see
         * `readTlsOptions` in `packages/server/src/tls-options.ts`. Without a usable one, the
         * server serves only its HTTPS setup, which sets this.
         *
         * Intentionally absent from `required` so configs written by older builds still load.
         */
        tlsCertPath: {
            type: 'string',
            default: '',
            title: 'HTTPS certificate path',
            description:
                'Path to a .crt file. Agent Storm is served over HTTPS using this certificate and the .key file of the same name beside it. Without a usable certificate, Agent Storm serves only its HTTPS setup, and only to this computer. Takes effect when Agent Storm restarts.',
        },
        /** Intentionally absent from `required` so configs written by older builds still load. */
        composerPathRoot: {
            type: 'string',
            default: '',
            title: 'Highest folder for @ suggestions',
            description:
                "The highest folder @ can browse. Leave blank for home (~). The thread's own folder is always available.",
        },
        /** Intentionally absent from `required` so configs written by older builds still load. */
        muteNotifications: {
            type: 'boolean',
            default: false,
            title: 'Mute all notifications',
            description:
                'When on, no notification shows, in-app or by push, whatever each type and folder choice says.',
        },
        /**
         * The user's choice for each notification type and delivery they changed. A missing pair
         * follows the type's default.
         */
        notifications: {
            type: 'array',
            default: [],
            title: 'Notifications',
            items: {
                type: 'object',
                additionalProperties: false,
                title: 'Notification choice',
                properties: {
                    typeId: {
                        type: 'string',
                        title: 'Notification type id',
                    },
                    delivery: notificationDeliveryJsonSchema,
                    isEnabled: {
                        type: 'boolean',
                        title: 'Enabled',
                    },
                },
                required: [
                    'typeId',
                    'delivery',
                    'isEnabled',
                ],
            },
        },
        /** Choices for one folder, which beat `notifications`. A worktree inherits its repo's. */
        folderNotifications: {
            type: 'array',
            default: [],
            title: 'Folder notification overrides',
            items: {
                type: 'object',
                additionalProperties: false,
                title: 'Folder notification choice',
                properties: {
                    folder: {
                        type: 'string',
                        title: 'Folder',
                    },
                    typeId: {
                        type: 'string',
                        title: 'Notification type id',
                    },
                    delivery: notificationDeliveryJsonSchema,
                    isEnabled: {
                        type: 'boolean',
                        title: 'Enabled',
                    },
                },
                required: [
                    'folder',
                    'typeId',
                    'delivery',
                    'isEnabled',
                ],
            },
        },
    },
    required: [
        'postWorktreeCmd',
        'folderPostWorktreeCmds',
        'allowPlainCheckoutWorktrees',
        'askToPushPrChanges',
        'reviewSkill',
        'folderReviewSkills',
        'review',
        'typography',
        'forges',
        'useWebgl',
    ],
} as const satisfies JSONSchema;

export const settingsShape = mapSchemaToShape(settingsJsonSchema);

/** The settings each account has its own value for, which the settings file never holds. */
const accountSettingsSelection = {
    diffLayout: true,
    diffHideWhitespace: true,
    diffCollapseUnchanged: true,
    diffSoftWrap: true,
    diffHideAiExplanations: true,
    sidebarGrouping: true,
    sidebarFolderGroups: true,
    sidebarSorting: true,
    sortSidebarFolders: true,
    sidebarFolderOrder: true,
    sidebarThreadOrder: true,
    onlyShowRecent: true,
    accountPluginSettings: true,
    typography: true,
    keyboardShortcuts: true,
} as const;

export const accountSettingKeys = getObjectTypedKeys(accountSettingsSelection);

export const accountSettingsShape = pickShape(settingsShape, accountSettingsSelection);

/** Setting keys that a settings section's own element renders instead of a generic schema row. */
export const customSettingKeys = [
    'folderPostWorktreeCmds',
    'folderReviewSkills',
    'review',
    'typography',
    'forges',
    'pluginSettings',
    'accountPluginSettings',
    'keyboardShortcuts',
    'muteNotifications',
    'notifications',
    'folderNotifications',
] as const satisfies ReadonlyArray<keyof typeof settingsJsonSchema.properties>;

type CustomSettingKey = (typeof customSettingKeys)[number];

/** Settings that the Settings modal can render as a row built from the setting's schema. */
export type SchemaSettingKey = Exclude<
    keyof typeof settingsJsonSchema.properties,
    CustomSettingKey
>;

/** One repo in the sidebar's repo list. */
export const savedRepoShape = defineShape({
    path: '',
    /**
     * Milliseconds since epoch when the logged-in account last activated this repo or one of its
     * worktrees. Each account has its own. Missing until the first activation.
     */
    lastInteractedAtMs: optionalShape(0, {
        alsoUndefined: true,
    }),
    /**
     * Milliseconds since epoch when the logged-in account hid this repo from the sidebar. Missing
     * while it isn't hidden.
     */
    hiddenAtMs: optionalShape(0, {
        alsoUndefined: true,
    }),
});

/**
 * Live status of one session tab. Reported per session rather than only per pane so a pane with
 * several tabs can show which one is actually working — the folder-level `panes` fields collapse
 * every session of a kind into one value and would mark every tab busy when any single one is.
 */
export const paneSessionStatusShape = defineShape({
    kind: enumShape(PaneKind),
    sessionId: '',
    status: enumShape(PaneStatus),
});

/** One status per pane kind, reducing every session of that kind in a folder to one value. */
export const paneStatusesShape = defineShape({
    [PaneKind.Shell]: enumShape(PaneStatus),
} satisfies Record<PaneKind, unknown>);

export const folderInfoShape = defineShape({
    path: '',
    name: '',
    parentRepoPath: nullableShape(''),
    /**
     * Filesystem creation time of the folder in milliseconds since epoch, used by the sidebar's
     * "Sort by date" option. `0` when the backend couldn't stat the folder, which sorts the folder
     * last.
     */
    createdAtMs: 0,
    isWorktreeRoot: false,
    branch: nullableShape(''),
    git: {
        dirty: false,
        notPushed: false,
    },
    prUrl: nullableShape(''),
    prTitle: nullableShape(''),
    /** The branch the folder's PR merges into. */
    prBaseBranch: nullableShape(''),
    prStatus: enumShape(PrStatus),
    /** The reviewers the PR waits on while its status is `AwaitingOtherReviews`. */
    prAwaitedReviewers: optionalShape(awaitedReviewersShape, {
        alsoUndefined: true,
    }),
    /** Why an `AwaitingReview` or `ReReviewRequested` PR is not ready to review yet. */
    prReviewNotReadyReason: optionalShape(enumShape(PrReviewNotReadyReason), {
        alsoUndefined: true,
    }),
    panes: paneStatusesShape,
    /**
     * Per-session statuses behind the reduced `panes` values above, one entry per session the
     * daemon currently holds a PTY for. A session with no PTY yet has no entry at all.
     */
    sessionStatuses: [paneSessionStatusShape],
    /**
     * Milliseconds since epoch of the last keystroke the logged-in account sent to any of this
     * folder's panes, used by the sidebar's "Sort by activity" option. `0` for a folder nobody has
     * typed in since the activity store was created, which sorts the folder last.
     */
    lastActivityAtMs: 0,
    watchMode: {
        status: enumShape(WatchModeStatus),
        /** Why watch mode stopped or paused, or what it's waiting on. */
        message: '',
        /** Watch mode's AI tab, shown in every pane group of the folder. Empty when it has none. */
        sessionId: '',
    },
    /**
     * Whether one of the folder's settings files waits on the user's approval. Missing from folder
     * lists that didn't check.
     */
    hasUnapprovedSettings: optionalShape(false, {
        alsoUndefined: true,
    }),
    /**
     * The trusted folder that covers this one: itself or a parent. Missing when the folder isn't
     * trusted, so Agent Storm won't run its code.
     */
    trustedFolder: optionalShape('', {
        alsoUndefined: true,
    }),
    /**
     * The folder an admin refused to trust that covers this one: itself or a parent. Missing when
     * the folder is trusted or nobody refused it.
     */
    refusedFolder: optionalShape('', {
        alsoUndefined: true,
    }),
});

const foldersResponseShape = defineShape({
    user: optionalShape(publicUserShape, {
        alsoUndefined: true,
    }),
    folders: [folderInfoShape],
    /** Changes when the shared settings file changes. */
    settingsRevision: 0,
    /** Changes independently of the settings file so other windows pick up account preferences. */
    accountSettingsRevision: optionalShape(0, {
        alsoUndefined: true,
    }),
    repos: [savedRepoShape],
    /** Changes whenever the stored UI layout does, so a poller only fetches `/ui-layout` then. */
    uiLayoutRevision: 0,
    /** Changes whenever `/plugins` would answer differently, so a poller only fetches it then. */
    pluginsRevision: '',
    /**
     * Each plugin whose server part is still starting and said what it's doing, for its browser
     * part to show while calls to it wait.
     */
    startingPlugins: [
        {
            pluginId: '',
            status: '',
        },
    ],
    /**
     * The entry script of the frontend build the server serves, so a page built from an older one
     * reloads. Empty while a build is being written.
     */
    frontendBuildId: '',
    /** What the server machine's file manager is called, such as Finder. */
    fileManagerName: '',
});

/**
 * One session tab within a folder's pane. `id` is opaque and is the third segment of the daemon's
 * pane key. An unnamed session's tab shows its kind's label. Order within the owning array is the
 * tab order.
 */
export const sessionMetaShape = defineShape({
    id: '',
    name: '',
    /**
     * The pane group the tab belongs to, when the folder has more than one (see
     * {@link toPaneGroupKey}). Missing for the folder's own tabs.
     */
    scope: optionalShape('', {
        alsoUndefined: true,
    }),
    /** The account that made the tab. Missing for the server's own tabs, which admins see. */
    ownerUserId: optionalShape(UserIdShape, {
        alsoUndefined: true,
    }),
});

/**
 * Full session list for one folder. Every session mutation returns this so the frontend replaces
 * its list wholesale instead of patching and risking drift from the server's ordering.
 */
export const folderSessionsShape = defineShape({
    [PaneKind.Shell]: [sessionMetaShape],
} satisfies Record<PaneKind, unknown>);

const sessionListRequestShape = defineShape({
    folder: '',
});

const sessionCreateRequestShape = defineShape({
    folder: '',
    kind: enumShape(PaneKind),
    /** The pane group the new tab joins. Empty for the folder's own. */
    scope: optionalShape('', {
        alsoUndefined: true,
    }),
});

const sessionRenameRequestShape = defineShape({
    folder: '',
    kind: enumShape(PaneKind),
    sessionId: '',
    /** Empty clears the custom name, reverting the tab's label to its 1-based index. */
    name: '',
});

const sessionCloseRequestShape = defineShape({
    folder: '',
    kind: enumShape(PaneKind),
    sessionId: '',
});

const sessionScopeMoveRequestShape = defineShape({
    folder: '',
    fromScope: '',
    toScope: '',
});

/**
 * `sessionId` is optional so a browser left open across an upgrade (a phone on the LAN page, say)
 * keeps working: an omitted value resolves to the folder's first session, which is exactly the
 * single-pane behavior that client was built against.
 */
const paneActionRequestShape = defineShape({
    folder: '',
    kind: enumShape(PaneKind),
    sessionId: nullableShape(''),
});

const okResponseShape = defineShape({
    ok: true,
});

const pathRequestShape = defineShape({
    path: '',
});

const pathCheckResponseShape = defineShape({
    /** Server-resolved absolute path (with `~` expansion + `path.resolve`). */
    resolvedPath: '',
    /** True iff something exists at `resolvedPath` (file OR directory). */
    exists: false,
});

const pathCreateResponseShape = defineShape({
    /** Server-resolved absolute path that was created. */
    resolvedPath: '',
});

/**
 * Result of the backend's "is a newer agent-storm out?" probe: a checkout against upstream `dev`, a
 * release against the latest GitHub release. When the backend can't determine status (`git
 * ls-remote` failed, GitHub is unreachable, the user disabled the check, etc.) `isUpToDate` is
 * `null` and the sidebar suppresses its update banner. `isUpToDate === false` is the only signal
 * that triggers the banner.
 */
const updateStatusResponseShape = defineShape({
    isUpToDate: nullableShape(false),
    /** A release's version tag, or a checkout's commit. */
    currentVersion: nullableShape(''),
    latestVersion: nullableShape(''),
    /**
     * Whether `installUpdateEndpoint` can install the latest version. A checkout updates by
     * pulling.
     */
    canInstall: false,
    /** A release version that failed to install or to start. It isn't installed again. */
    failedVersion: nullableShape(''),
    /**
     * The latest release once it's installed beside the running one, ready for
     * `switchUpdateEndpoint`. `null` until then.
     */
    preparedVersion: nullableShape(''),
    /** The `@agent-storm/core` version of `preparedVersion`. */
    preparedCoreVersion: nullableShape(''),
    /** Running plugins that switching to `preparedVersion` would turn off. */
    pluginsToTurnOff: [pluginTurnedOffShape],
    /**
     * Whether switching to `preparedVersion` restarts the pty daemon, which closes every open
     * terminal.
     */
    switchClosesTerminals: false,
});

const repoTouchRequestShape = defineShape({
    /**
     * Path of the activated folder. Can be a top-level repo path OR a worktree path — the backend
     * resolves to the owning repo before stamping its `lastInteractedAtMs`. Folders not in the repo
     * list (e.g. stale paths, freshly-deleted worktrees) are silently no-op'd.
     */
    folder: '',
});

/**
 * One reaction bucket on a comment. `count` is everyone's reactions of that kind;
 * `viewerHasReacted` is what makes the button a toggle rather than a duplicate-add.
 */
const gitHubReactionGroupShape = defineShape({
    reaction: enumShape(GitHubReaction),
    count: 0,
    viewerHasReacted: false,
    /** The first few reactors' logins, so `count` can exceed its length. */
    reactors: [''],
});

/**
 * A single comment, in either a review thread or the PR's main conversation. `id` is the GraphQL
 * node id, which is what the reaction and reply mutations address. `body` is raw markdown — the
 * pane renders it as preformatted text rather than pulling in a markdown renderer or injecting
 * GitHub's `bodyHTML` into the page.
 */
const gitHubCommentShape = defineShape({
    id: '',
    author: '',
    authorAvatarUrl: '',
    body: '',
    /**
     * GitHub's own rendering of `body`, which is what github.com displays. Rendering markdown from
     * this rather than parsing `body` in the browser keeps code fences, task lists, issue
     * references, and `@mentions` looking exactly like they do on GitHub, at the cost of the
     * frontend having to scrub the HTML before it goes into the DOM.
     */
    bodyHtml: '',
    /** UTC ISO 8601, straight from GitHub. */
    createdAt: '',
    url: '',
    reactions: [gitHubReactionGroupShape],
    /** The viewer wrote this comment and GitHub still lets them change it. */
    viewerCanEdit: false,
});

/**
 * One inline review conversation, anchored to a file and line. `line` is null once the thread goes
 * outdated (GitHub can no longer map it onto the current diff), which is also when `isOutdated`
 * flips.
 */
const gitHubReviewThreadShape = defineShape({
    id: '',
    path: '',
    line: nullableShape(0),
    isResolved: false,
    isOutdated: false,
    /** False for threads the token's account isn't allowed to (un)resolve — the button disables. */
    viewerCanResolve: false,
    /** The diff excerpt GitHub anchors the thread to, as a unified patch fragment. */
    diffHunk: '',
    comments: [gitHubCommentShape],
});

/** One reviewer's latest verdict. Body is empty for a bare approval with no written summary. */
const gitHubReviewShape = defineShape({
    id: '',
    author: '',
    authorAvatarUrl: '',
    state: enumShape(GitHubReviewState),
    body: '',
    /** See {@link gitHubCommentShape}'s `bodyHtml`. */
    bodyHtml: '',
    createdAt: '',
    url: '',
});

/**
 * Someone asked to review who hasn't submitted one yet. A team request carries the team's name;
 * GitHub gives no way to tell it apart from a user by name alone, and the pane doesn't need to.
 */
const gitHubReviewRequestShape = defineShape({
    reviewer: '',
    reviewerAvatarUrl: '',
});

/**
 * A single CI entry on the PR's head commit — one GitHub Actions job, or one third-party commit
 * status. `workflow` is the owning workflow's name for an Actions job and empty for a status;
 * together with `name` it reproduces github.com's "Workflow / job" label.
 */
const gitHubCheckShape = defineShape({
    name: '',
    workflow: '',
    state: enumShape(GitHubCheckState),
    /** Link to the run's logs. Empty when GitHub didn't supply one. */
    url: '',
    /** The status's one-line summary. Actions jobs don't have one. */
    description: '',
});

export const gitHubPrShape = defineShape({
    /** GraphQL node id of the PR itself — the subject a new conversation comment attaches to. */
    id: '',
    /** The base repository's owner. */
    owner: '',
    repoName: '',
    number: 0,
    url: '',
    title: '',
    /** GitHub's rendering of `title`, so inline code spans in a title survive. */
    titleHtml: '',
    /** The PR description. Empty when the author left it blank. */
    body: '',
    bodyHtml: '',
    state: enumShape(GitHubPrState),
    author: '',
    authorAvatarUrl: '',
    baseRefName: '',
    headRefName: '',
    createdAt: '',
    /** Rollup verdict across every entry in `checkRuns`. */
    checks: enumShape(GitHubCheckState),
    checkRuns: [gitHubCheckShape],
    reviews: [gitHubReviewShape],
    /** Outstanding review requests, including re-requests from someone who already reviewed. */
    reviewRequests: [gitHubReviewRequestShape],
    threads: [gitHubReviewThreadShape],
    /** Top-level conversation comments, oldest first. Review summaries are in `reviews`. */
    comments: [gitHubCommentShape],
});

/** Names one PR. `owner` is the base repository's owner. */
export const pullRequestRefShape = defineShape({
    owner: '',
    repoName: '',
    number: 0,
});

/** Names one PR by its head branch, which is how manual reviews are recorded. */
export const pullRequestBranchShape = defineShape({
    owner: '',
    repoName: '',
    branchName: '',
});

const pullRequestTextShape = defineShape({
    title: '',
    /** GitHub's rendering of `title`, so inline code spans in a title survive. */
    titleHtml: '',
    url: '',
    /** The description. See {@link gitHubCommentShape}'s `bodyHtml`. */
    bodyHtml: '',
});

/** One queued PR as the Review tab shows it. */
export const reviewQueuePrShape = defineShape({
    ...pullRequestRefShape.default,
    ...pullRequestTextShape.default,
    /** The head branch. */
    branchName: '',
    /** The branch this PR merges into: another listed PR's `branchName` when it's stacked on it. */
    baseBranchName: '',
    /** The commit the head branch points at. */
    headSha: '',
    isDraft: false,
    /**
     * How many listed PRs this one is stacked under, through its base branch being another listed
     * PR's head. 0 for a PR that isn't stacked. A stacked PR comes right after its parent.
     */
    chainDepth: 0,
    /**
     * Where other people's reviews leave the PR, unlike a Build folder's `prStatus`, which tracks
     * the viewer's own review. `None` for a draft.
     */
    prStatus: enumShape(PrStatus),
    /** The reviewers the PR waits on while its status is `AwaitingOtherReviews`. */
    prAwaitedReviewers: optionalShape(awaitedReviewersShape, {
        alsoUndefined: true,
    }),
    /** Why an `AwaitingReview` or `ReReviewRequested` PR is not ready to review yet. */
    prReviewNotReadyReason: optionalShape(enumShape(PrReviewNotReadyReason), {
        alsoUndefined: true,
    }),
    /** The viewer's own PRs can't get a review folder. */
    isViewerAuthor: false,
    /** GitHub has an open request for the viewer's review. */
    isAwaitingViewerReview: false,
    /** The viewer has submitted a review of the PR before. A pending review doesn't count. */
    hasViewerReviewed: false,
    /** Busy while Agent Storm runs a manual review action on the PR. */
    threadStatus: enumShape(PaneStatus),
    /** Empty when the author's account was deleted. */
    author: '',
    authorAvatarUrl: '',
    /** The PR's author stands in when it has no assignees, matching review-vir. */
    assignees: [
        {
            login: '',
            avatarUrl: '',
        },
    ],
});

/** The server's cached copy of the review queue, which it refreshes on its own schedule. */
export const reviewQueueResponseShape = defineShape({
    pullRequests: [reviewQueuePrShape],
    /**
     * Remote list only: open, non-draft PRs the viewer has reviewed, isn't assigned to, and no
     * longer has a pending review request on.
     */
    reviewedPullRequests: optionalShape([reviewQueuePrShape], {
        alsoUndefined: true,
    }),
    /** Unix milliseconds of the last successful fetch. 0 until the first one lands. */
    updatedAt: 0,
    isUpdating: false,
    /** Why the latest fetch failed. Empty when it succeeded; `pullRequests` keeps older data. */
    error: '',
});

/** Someone asking for the `gh` account's review. Empty `requester` for a deleted account. */
const reviewRequestEventShape = defineShape({
    id: '',
    requester: '',
    requesterAvatarUrl: '',
    createdAt: '',
    /** Whether an earlier request for the same account came first. */
    isReRequest: false,
});

const pushEventShape = defineShape({
    id: '',
    pusher: '',
    pusherAvatarUrl: '',
    createdAt: '',
    isForcePush: false,
    /** Abbreviated. Empty when GitHub no longer has a force push's resulting commit. */
    commitHash: '',
});

/**
 * Someone asked to review the PR, or whose latest verdict approved it or requested changes. An
 * outstanding request outranks that person's earlier verdict.
 */
const reviewPrReviewerShape = defineShape({
    login: '',
    avatarUrl: '',
    /** `Pending` while a request is outstanding. */
    state: enumShape(GitHubReviewState),
});

export const reviewPrShape = defineShape({
    /** Every reviewer, not only the `gh` account, sorted by login. */
    reviewers: [reviewPrReviewerShape],
    /** The `gh` account. */
    viewer: {
        login: '',
        avatarUrl: '',
    },
    ...pullRequestTextShape.default,
    branchName: '',
    baseBranchName: '',
    /**
     * Only the inline and file-level threads the `gh` account started, plus every unresolved thread
     * when that account is assigned to the PR.
     */
    threads: [gitHubReviewThreadShape],
    /** The reviews the `gh` account submitted plus every other reviewer's approvals, oldest first. */
    reviews: [gitHubReviewShape],
    /** Only requests for the `gh` account's review, oldest first. */
    reviewRequests: [reviewRequestEventShape],
    /**
     * One entry per commit, dated and attributed by the commit since GitHub doesn't record when it
     * was pushed, plus one per force push, oldest first.
     */
    pushes: [pushEventShape],
    /** Unix milliseconds of the GitHub fetch this came from. */
    fetchedAt: 0,
});

export const manualReviewStateShape = defineShape({
    status: enumShape(ManualReviewStatus),
    /** True while the operation that set `status` is still running. */
    isPending: false,
    /** Unix milliseconds. */
    lastUpdatedAt: 0,
    /**
     * The PR head commit the review's working tree was staged from. Missing for reviews started
     * before it was recorded.
     */
    headSha: optionalShape('', {
        alsoUndefined: true,
    }),
    /** Top of the checkout the review runs in. */
    folder: optionalShape('', {
        alsoUndefined: true,
    }),
});

export type ManualReviewState = typeof manualReviewStateShape.runtimeType;

const paneInputRequestShape = defineShape({
    folder: '',
    kind: enumShape(PaneKind),
    /** Omitted types into the folder's first tab of `kind`, creating one if it has none. */
    sessionId: optionalShape('', {
        alsoUndefined: true,
    }),
    text: '',
});

/**
 * Files above this size skip content loading entirely. A multi-megabyte file would be diffed
 * character-by-character in the browser, which is exactly the mobile stall the Diff pane exists to
 * avoid.
 */
export const maxDiffFileBytes = 2 * 1024 * 1024;

/**
 * Line ceiling, checked separately from {@link maxDiffFileBytes} because the browser-side diff costs
 * far more per line than per byte. A 20k-line file with a quarter of its lines changed diffs in
 * about half a second; at 50k lines that is closer to three, and past that the algorithm gives up
 * on an exact answer anyway. Files over this get the placeholder, with a button to render anyway
 * for the cases where the wait is worth it.
 */
export const maxDiffFileLines = 20_000;

/**
 * Size ceiling per side for an image diff, well under the buffer the server's `git show` runs with.
 * Base64 inflates a blob by a third on its way through the JSON response, so this is about 5.5 MB
 * on the wire for the largest image that still renders.
 */
export const maxDiffImageBytes = 4 * 1024 * 1024;

export const settingsEndpoint = defineEndpoint({
    path: '/settings',
    requests: {
        [HttpMethod.Get]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: settingsShape,
                },
            },
        },
        [HttpMethod.Put]: {
            requestData: settingsShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: settingsShape,
                },
            },
        },
        [HttpMethod.Patch]: {
            requestData: partialShape(accountSettingsShape),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: settingsShape,
                },
            },
        },
    },
});

/** The read-only settings files that apply to a folder, nearest first. */
export const folderSettingsEndpoint = defineEndpoint({
    path: '/settings/folder',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                folder: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        files: [
                            {
                                path: '',
                                /** The file's text, which approving it approves. */
                                contents: '',
                                contentHash: '',
                                approval: enumShape(FolderSettingsApproval),
                                /** Why the file, or part of it, is ignored. Empty when it applies. */
                                problem: '',
                            },
                        ],
                        /**
                         * The trusted folder that covers `folder`: itself or a parent. Missing when
                         * it isn't trusted, so its settings files are ignored.
                         */
                        trustedFolder: optionalShape('', {
                            alsoUndefined: true,
                        }),
                        /**
                         * The folder an admin refused to trust that covers `folder`. Missing when
                         * `folder` is trusted or nobody refused it.
                         */
                        refusedFolder: optionalShape('', {
                            alsoUndefined: true,
                        }),
                        /**
                         * The PR whose manual review copy holds `folder`. Folder trust never covers
                         * a review copy: only trusting its PR's source and author does.
                         */
                        reviewPullRequest: optionalShape(pullRequestRefShape, {
                            alsoUndefined: true,
                        }),
                    }),
                },
            },
        },
    },
});

/**
 * Approves or denies a folder settings file's text, or forgets that decision. Approving text other
 * than the file's current text approves nothing.
 */
export const folderSettingsApprovalEndpoint = defineEndpoint({
    path: '/settings/folder/approval',
    requests: {
        [HttpMethod.Put]: {
            requestData: defineShape({
                path: '',
                /** The `contentHash` of the text the user saw. */
                contentHash: '',
                decision: enumShape(FolderSettingsDecision),
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        ok: true,
                    }),
                },
            },
        },
    },
});

/**
 * Trusts a folder and every folder beneath it, letting Agent Storm run their code, refuses to trust
 * them, or forgets either. Forgetting a folder that a trusted parent covers changes nothing.
 */
export const folderTrustEndpoint = defineEndpoint({
    path: '/folders/trust',
    requests: {
        [HttpMethod.Put]: {
            requestData: defineShape({
                folder: '',
                decision: enumShape(FolderTrustDecision),
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        ok: true,
                    }),
                },
            },
        },
    },
});

/**
 * Opens a folder settings file in VS Code on the machine running the server. Only opens files named
 * like a settings file, so it can't open arbitrary paths.
 */
export const folderSettingsOpenEndpoint = defineEndpoint({
    path: '/settings/folder/open',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                path: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/** Every external plugin, and what the user chose for each plugin. */
export const pluginsEndpoint = defineEndpoint({
    path: '/plugins',
    requests: {
        [HttpMethod.Get]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: pluginsResponseShape,
                },
            },
        },
    },
});

/** Stores what the user chose for a plugin. A null `decision` forgets the choice. */
export const pluginDecisionEndpoint = defineEndpoint({
    path: '/plugins/decision',
    requests: {
        [HttpMethod.Put]: {
            requestData: defineShape({
                pluginId: '',
                decision: nullableShape(enumShape(PluginDecision)),
                /**
                 * The `contentHash` of the version the user saw. Approving fails when the plugin's
                 * files no longer match it.
                 */
                contentHash: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: pluginsResponseShape,
                },
            },
        },
    },
});

/**
 * An active plugin's browser code, as text. Fails for any plugin that isn't active, so no plugin's
 * code reaches the browser before the user approves it.
 */
export const pluginCodeEndpoint = defineEndpoint({
    path: '/plugins/code',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                pluginId: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        code: '',
                        /** Which version of the plugin `code` is. */
                        contentHash: '',
                    }),
                },
            },
        },
    },
});

/**
 * Answers one call of a running plugin's API with its server part. The plugin's `definePluginApi`
 * shapes validate `request` on the server and `response` in the browser.
 */
export const pluginCallEndpoint = defineEndpoint({
    path: '/plugins/call',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                pluginId: '',
                call: '',
                request: unknownShape(),
            }),
            responses: {
                [HttpStatus.Ok]: {
                    /** A failed call carries its error's message, for the plugin to show. */
                    responseData: unionShape(
                        defineShape({
                            response: unknownShape(),
                        }),
                        defineShape({
                            errorMessage: '',
                        }),
                    ),
                },
            },
        },
    },
});

/**
 * Carries every running plugin's events from its server part to each open window. One socket for
 * all plugins, so a window holds one connection however many plugins it runs.
 */
export const pluginEventsWebSocket = defineWebSocket({
    path: '/plugins/events',
    hostMessage: defineShape({
        pluginId: '',
        event: '',
        data: unknownShape(),
    }),
});

/**
 * The server sends this event on {@link pluginEventsWebSocket}, with an empty `pluginId`, every
 * {@link pluginEventsHeartbeatInterval}, so a window can tell a socket the network dropped without
 * closing it from one that is only quiet.
 */
export const pluginEventsHeartbeatEvent = 'heartbeat';

/** How often the server sends {@link pluginEventsHeartbeatEvent}. */
export const pluginEventsHeartbeatInterval = {
    milliseconds: 15_000,
} as const;

/**
 * Events the server itself sends on {@link pluginEventsWebSocket}, under the same empty `pluginId`
 * as {@link pluginEventsHeartbeatEvent}.
 */
export const coreEventsApi = definePluginApi({
    pluginId: '',
    calls: {},
    events: {
        /** A window closed setup with Done or Skip setup, finishing these steps. */
        onboardingFinished: defineShape({
            steps: [
                '',
            ],
        }),
    },
});

/** Whether the user is looking at a window, and the route it shows. */
export const notificationWindowStateShape = defineShape({
    isActive: false,
    /** The browser the window is in, which push notifications follow. */
    deviceId: '',
    /** The route the window shows. */
    paths: [
        '',
    ],
});

/** Dismissed toast IDs, sent to open windows including the one that reported them. */
const dismissedNotificationsShape = defineShape({
    dismissedIds: [
        '',
    ],
});

/**
 * Carries notifications to each open window, which shows them as toasts. A window tells the server
 * whether the user is looking at it, so a device that just showed a toast isn't also pushed to. A
 * window also reports the toasts its user dismissed and receives the server's confirmation.
 */
export const notificationsWebSocket = defineWebSocket({
    path: '/notifications',
    clientMessage: defineShape(
        unionShape(notificationWindowStateShape, dismissedNotificationsShape),
    ),
    hostMessage: defineShape(unionShape(notificationShape, dismissedNotificationsShape)),
});

/** A device's Web Push subscription, as `PushSubscription.toJSON()` gives its parts. */
export const pushSubscriptionShape = defineShape({
    endpoint: '',
    p256dh: '',
    auth: '',
});

/** The server's VAPID public key, which a device subscribes to push with. */
export const pushKeyEndpoint = defineEndpoint({
    path: '/push/key',
    requests: {
        [HttpMethod.Get]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        publicKey: '',
                    }),
                },
            },
        },
    },
});

/** Saves a device's push subscription, which every later push goes to. */
export const pushSubscribeEndpoint = defineEndpoint({
    path: '/push/subscribe',
    requests: {
        [HttpMethod.Post]: {
            requestData: intersectShape(pushSubscriptionShape, {
                /** The browser that subscribed, as its windows report it. */
                deviceId: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        ok: true,
                    }),
                },
            },
        },
    },
});

/** Forgets a device's push subscription. */
export const pushUnsubscribeEndpoint = defineEndpoint({
    path: '/push/unsubscribe',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                endpoint: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        ok: true,
                    }),
                },
            },
        },
    },
});

/** Pushes a test notification to one device. */
export const pushTestEndpoint = defineEndpoint({
    path: '/push/test',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                endpoint: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        /** Empty when the push service accepted it. */
                        errorMessage: '',
                    }),
                },
            },
        },
    },
});

/** The side a diff list reads as one stacked review, or `false` for a single-file diff. */
export const diffReviewSideShape = unionShape(enumShape(GitDiffSide), exactShape(false));

/** What one of a Diff tab's diff lists has open. */
export const diffSelectionShape = defineShape({
    /** The open file, as the list's side-plus-path select value. */
    file: optionalShape('', {
        alsoUndefined: true,
    }),
    reviewSide: optionalShape(diffReviewSideShape, {
        alsoUndefined: true,
    }),
    /** The list's collapsed side sections. A missing side is expanded. */
    collapsedSides: optionalShape(
        recordShape({
            keys: enumShape(GitDiffSide),
            values: false,
            partial: true,
        }),
        {
            alsoUndefined: true,
        },
    ),
});

export type DiffSelection = typeof diffSelectionShape.runtimeType;

/** A Diff tab's own state. */
export const diffTabStateShape = defineShape({
    /** Which checkout the tab shows. */
    diffView: enumShape(DiffView),
    /**
     * What the tab's list for each checkout has open. A missing value falls back to whatever any
     * Diff tab last opened in that checkout.
     */
    diffSelections: recordShape({
        keys: enumShape(DiffView),
        values: diffSelectionShape,
        partial: true,
    }),
});

export type DiffTabState = typeof diffTabStateShape.runtimeType;

/** A Files tab's own state. */
export const filesTabStateShape = defineShape({
    /** Folder-relative path of the shown file, `''` for none. */
    openPath: '',
    /**
     * Folder-relative paths of the open files, in tab order. An `openPath` missing from them takes
     * the preview tab's place, so setting `openPath` alone opens a file.
     */
    tabPaths: [
        '',
    ],
    /** The tab the next opened file replaces, like VS Code's preview tab. `''` for none. */
    previewPath: '',
    /**
     * Folder-relative paths of the expanded folders. A folder inside a collapsed one stays listed,
     * so it is still open when its parent opens again.
     */
    expandedPaths: [
        '',
    ],
    isTreeHidden: false,
    /** Shows a Markdown, HTML, or SVG file rendered instead of its source. */
    isPreviewShown: false,
    isSoftWrapped: false,
});

export type FilesTabState = typeof filesTabStateShape.runtimeType;

/** An Activity tab's own state. */
export const activityTabStateShape = defineShape({
    /** The tab's own app route: its activity's id, then what that activity selects. */
    activityPaths: [''],
});

export type ActivityTabState = typeof activityTabStateShape.runtimeType;

/**
 * A tab's own state. Only the tab's pane reads it, through the pane's own state shape, so each pane
 * picks its own keys.
 */
export const tabStateShape = recordShape({
    keys: '',
    values: unknownShape(),
});

export type TabState = typeof tabStateShape.runtimeType;

export const paneTabShape = defineShape({
    /** `${kind}:${sessionId}` for a session tab. Any other tab's id only has to be unique. */
    id: '',
    /**
     * The id of the pane the tab shows. A session tab's is its session's `PaneKind`. A kind no
     * registered pane has shows as an unknown tab.
     */
    kind: '',
    /** Shown instead of the kind's label. A session tab's name lives on its session instead. */
    name: optionalShape('', {
        alsoUndefined: true,
    }),
    /** Set by whoever opens or changes the tab. */
    state: optionalShape(tabStateShape, {
        alsoUndefined: true,
    }),
});

export type PaneTab = typeof paneTabShape.runtimeType;

/**
 * A folder's tabs, in groups tiled by splits, as every window shows them. Which tab is selected is
 * kept apart, in a {@link TabSelection}. Groups and splits are kept in flat maps keyed by node id,
 * with each split listing its children's ids, so the whole tree validates with a shape. A node id
 * names a group when it's in `groups` and a split when it's in `splits`.
 */
export const sharedTabLayoutShape = defineShape({
    tabs: recordShape({
        keys: '',
        values: paneTabShape,
    }),
    groups: recordShape({
        keys: '',
        values: {
            tabIds: [''],
        },
    }),
    splits: recordShape({
        keys: '',
        values: {
            direction: enumShape(SplitDirection),
            childIds: [''],
            /** Each child's share of the split, summing to 1. */
            sizes: [0],
        },
    }),
    rootId: '',
    /** Counter for new node ids, so creating one never needs randomness. */
    nextNodeId: 0,
});

export type SharedTabLayout = typeof sharedTabLayoutShape.runtimeType;

/** Which tab is shown in each group of a {@link SharedTabLayout}, and which group was last used. */
export const tabSelectionShape = defineShape({
    /** The group the user last picked a tab in, where new tabs go by default. */
    activeGroupId: '',
    activeTabIdByGroup: recordShape({
        keys: '',
        values: '',
    }),
});

export type TabSelection = typeof tabSelectionShape.runtimeType;

/** A null character can't be in a path, so no folder's key can be mistaken for a scoped one. */
const paneGroupKeySeparator = '\0';

/**
 * Keys a pane group's tab layout. A folder's own pane group is keyed by its path. A scoped one,
 * such as a Build thread's, shares the folder's terminals' working directory but keeps its own
 * tabs. One whose tabs belong to a page instead of a folder has only a scope.
 */
export function toPaneGroupKey({
    folder,
    scope,
}: Readonly<{
    folder: string | undefined;
    scope?: string | undefined;
}>) {
    return scope ? `${folder || ''}${paneGroupKeySeparator}${scope}` : folder || '';
}

/** Reverses {@link toPaneGroupKey}. */
export function parsePaneGroupKey(key: string) {
    const separatorIndex = key.indexOf(paneGroupKeySeparator);
    return separatorIndex < 0
        ? {
              folder: key,
              scope: undefined,
          }
        : {
              folder: key.slice(0, separatorIndex) || undefined,
              scope: key.slice(separatorIndex + paneGroupKeySeparator.length),
          };
}

/** UI layout kept on the server so every window shows the same one. */
export const uiLayoutShape = defineShape({
    /** Keyed by {@link toPaneGroupKey}. */
    tabLayouts: recordShape({
        keys: '',
        values: sharedTabLayoutShape,
    }),
    /**
     * The selection last made in each pane group, keyed by {@link toPaneGroupKey}. A window uses it
     * wherever it has no valid selection of its own.
     */
    tabSelections: recordShape({
        keys: '',
        values: tabSelectionShape,
    }),
    /** The main tabs' order. Missing tabs go after the listed ones, unknown ones are ignored. */
    mainTabOrder: [''],
    /**
     * Whether each activity is turned on, keyed by activity id. An activity with no entry uses its
     * own default. A turned-off activity has no vertical tab, no new-tab entry, and its URL
     * redirects.
     */
    enabledActivities: recordShape({
        keys: '',
        values: false,
    }),
    /**
     * The latest value of each remembered selection (such as the Review tab's selected PR), keyed
     * by its storage key. A window uses it when neither it nor its browser remembers one.
     */
    rememberedSelections: recordShape({
        keys: '',
        values: '',
    }),
    /** `owner/repoName/number` of each PR the user hid in the Review sidebar. */
    hiddenPullRequests: [''],
});

export type UiLayout = typeof uiLayoutShape.runtimeType;

export const uiLayoutEndpoint = defineEndpoint({
    path: '/ui-layout',
    requests: {
        [HttpMethod.Get]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: uiLayoutShape,
                },
            },
        },
    },
});

const tabLayoutSaveResponseShape = intersectShape(uiLayoutShape, {
    /** The revision of the returned snapshot, when no write overlapped its read. */
    uiLayoutRevision: optionalShape(0, {
        alsoUndefined: true,
    }),
});

export type TabLayoutSaveResponse = typeof tabLayoutSaveResponseShape.runtimeType;

export const tabLayoutSaveEndpoint = defineEndpoint({
    path: '/ui-layout/tab-layout',
    requests: {
        [HttpMethod.Put]: {
            requestData: defineShape({
                /** Omitted for a page's pane group, which has only a `scope`. */
                folder: optionalShape('', {
                    alsoUndefined: true,
                }),
                /** Empty for the folder's own pane group. See {@link toPaneGroupKey}. */
                scope: optionalShape('', {
                    alsoUndefined: true,
                }),
                /** Omitted when only the selection changed. */
                layout: optionalShape(sharedTabLayoutShape, {
                    alsoUndefined: true,
                }),
                /** Omitted unless the selection changed. */
                selection: optionalShape(tabSelectionShape, {
                    alsoUndefined: true,
                }),
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: tabLayoutSaveResponseShape,
                },
            },
        },
    },
});

/** Saves one remembered selection. An empty `value` removes it. */
export const rememberedSelectionSaveEndpoint = defineEndpoint({
    path: '/ui-layout/remembered-selection',
    requests: {
        [HttpMethod.Put]: {
            requestData: defineShape({
                key: '',
                value: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: uiLayoutShape,
                },
            },
        },
    },
});

/**
 * Hides one PR or shows it again, so windows hiding different PRs at once keep each other's
 * changes.
 */
export const hiddenPullRequestSaveEndpoint = defineEndpoint({
    path: '/ui-layout/hidden-pull-request',
    requests: {
        [HttpMethod.Put]: {
            requestData: defineShape({
                /** An entry of {@link uiLayoutShape}'s `hiddenPullRequests`. */
                key: '',
                isHidden: false,
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: uiLayoutShape,
                },
            },
        },
    },
});

/** Saves whichever of the vertical tab bar's order and the enabled activities is given. */
export const activityBarSaveEndpoint = defineEndpoint({
    path: '/ui-layout/activity-bar',
    requests: {
        [HttpMethod.Put]: {
            requestData: defineShape({
                order: optionalShape([''], {
                    alsoUndefined: true,
                }),
                enabledActivities: optionalShape(
                    recordShape({
                        keys: '',
                        values: false,
                    }),
                    {
                        alsoUndefined: true,
                    },
                ),
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: uiLayoutShape,
                },
            },
        },
    },
});

export const foldersEndpoint = defineEndpoint({
    path: '/folders',
    requests: {
        [HttpMethod.Get]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: foldersResponseShape,
                },
            },
        },
    },
});

export const updateCheckEndpoint = defineEndpoint({
    path: '/update-check',
    requests: {
        [HttpMethod.Get]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: updateStatusResponseShape,
                },
            },
        },
    },
});

/**
 * Starts installing the latest release in the background, without switching to it. The update
 * check's `preparedVersion` becomes the new version once it's ready, or its `failedVersion` does
 * when it fails.
 */
export const installUpdateEndpoint = defineEndpoint({
    path: '/update-install',
    requests: {
        [HttpMethod.Post]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/**
 * Switches to the prepared release. The update check's `currentVersion` becomes the new version
 * once it runs, or its `failedVersion` does when it fails to start.
 */
export const switchUpdateEndpoint = defineEndpoint({
    path: '/update-switch',
    requests: {
        [HttpMethod.Post]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/**
 * A plugin's setup step's id. The plugin's id prefix keeps it apart from other plugins' steps and
 * from core's `OnboardingStep` values.
 */
export function buildPluginOnboardingStepId({
    pluginId,
    name,
}: Readonly<{
    pluginId: string;
    name: string;
}>) {
    return `${pluginId}:${name}`;
}

const startAtLoginStatusShape = defineShape({
    /** Only a release started by `npx agent-storm`, on macOS or Linux, can start at login. */
    canStartAtLogin: false,
    isStartAtLoginEnabled: false,
});

/** The first-run setup's steps that are still to do, and what the steps check. */
const onboardingStatusShape = defineShape({
    /**
     * The steps that apply here, aren't done, and were never finished or skipped, in order: core's
     * `OnboardingStep` values, then running plugins' step ids. Setup opens on its own while there
     * are any.
     */
    pendingSteps: [
        '',
    ],
    /** `gh auth status` succeeds. */
    isGitHubConnected: false,
    ...startAtLoginStatusShape.default,
});

export const onboardingEndpoint = defineEndpoint({
    path: '/onboarding',
    requests: {
        [HttpMethod.Get]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: onboardingStatusShape,
                },
            },
        },
        /** Records steps as finished or skipped, so they never open setup again. */
        [HttpMethod.Post]: {
            requestData: defineShape({
                steps: [
                    '',
                ],
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

export const startAtLoginEndpoint = defineEndpoint({
    path: '/start-at-login',
    requests: {
        [HttpMethod.Get]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: startAtLoginStatusShape,
                },
            },
        },
        /** Adds or removes the login item. The change takes effect at the next login. */
        [HttpMethod.Post]: {
            requestData: defineShape({
                isEnabled: false,
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: startAtLoginStatusShape,
                },
            },
        },
    },
});

/**
 * A `gh auth login` for the GitHub setup step. The user enters `userCode` at `verificationUrl`, on
 * any device, and gh finishes on its own once GitHub approves it.
 */
const githubLoginShape = defineShape({
    userCode: '',
    verificationUrl: '',
    isConnected: false,
    /** Why the login stopped without logging in. Empty while it runs and once it succeeded. */
    errorMessage: '',
});

export const githubLoginEndpoint = defineEndpoint({
    path: '/github-login',
    requests: {
        /** Polled while the user enters the code. */
        [HttpMethod.Get]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: githubLoginShape,
                },
            },
        },
        /** Starts a login, or joins the one already running, and answers once gh has a code. */
        [HttpMethod.Post]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: githubLoginShape,
                },
            },
        },
    },
});

export const restartPaneEndpoint = defineEndpoint({
    path: '/panes/restart',
    requests: {
        [HttpMethod.Post]: {
            requestData: paneActionRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/**
 * Types `text` into a pane and presses Enter, starting the pane's process first if it isn't
 * running.
 */
export const paneInputEndpoint = defineEndpoint({
    path: '/panes/input',
    requests: {
        [HttpMethod.Post]: {
            requestData: paneInputRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

export const sessionListEndpoint = defineEndpoint({
    path: '/sessions/list',
    requests: {
        [HttpMethod.Post]: {
            requestData: sessionListRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: folderSessionsShape,
                },
            },
        },
    },
});

/**
 * Appends a new session to the end of the folder+kind list. The PTY is not spawned here — it spawns
 * lazily on the first `/pty` attach, matching how the original single session per pane behaves.
 */
export const sessionCreateEndpoint = defineEndpoint({
    path: '/sessions/create',
    requests: {
        [HttpMethod.Post]: {
            requestData: sessionCreateRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: folderSessionsShape,
                },
            },
        },
    },
});

export const sessionRenameEndpoint = defineEndpoint({
    path: '/sessions/rename',
    requests: {
        [HttpMethod.Post]: {
            requestData: sessionRenameRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: folderSessionsShape,
                },
            },
        },
    },
});

/** Drops the session from the store and kills its PTY. */
export const sessionCloseEndpoint = defineEndpoint({
    path: '/sessions/close',
    requests: {
        [HttpMethod.Post]: {
            requestData: sessionCloseRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: folderSessionsShape,
                },
            },
        },
    },
});

/**
 * Moves every session in one pane group of the folder into another, keeping their PTYs running.
 * Pane group scopes are as in `toPaneGroupKey`.
 */
export const sessionScopeMoveEndpoint = defineEndpoint({
    path: '/sessions/move-scope',
    requests: {
        [HttpMethod.Post]: {
            requestData: sessionScopeMoveRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: folderSessionsShape,
                },
            },
        },
    },
});

const clientErrorRequestShape = defineShape({
    /** `error.message`, or the stringified value when something other than an `Error` was thrown. */
    message: '',
    /** Absent when the thrown value carried no stack (a non-`Error` throw, or a bare event). */
    stack: nullableShape(''),
    /** Where in the frontend the error was caught, e.g. `render:vir-diff-pane` or `window.onerror`. */
    source: '',
    /** The page URL at the time of the error, so a route-specific crash is reproducible. */
    pageUrl: '',
});

/**
 * Frontend crash sink. The app runs as an installed PWA on phones and on desktop, where there is no
 * devtools console to read a stack from, so the browser ships errors here and the backend appends
 * them to a log file the developer (or an AI agent) can read.
 */
export const clientErrorEndpoint = defineEndpoint({
    path: '/client-error',
    requests: {
        [HttpMethod.Post]: {
            requestData: clientErrorRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/** The debug log's events that time one request, which `npm run perf-report` summarizes. */
export enum TimedDebugLogEvent {
    /** A server request other than a plugin call. */
    Request = 'request',
    PluginCall = 'plugin-call',
    /** A request's round trip as the browser saw it. */
    ClientRequest = 'client-request',
}

export const clientDebugLogRequestShape = defineShape({
    /** Random per page load, to tell apart windows writing at the same time. */
    windowId: '',
    pageUrl: '',
    entries: [
        {
            at: '',
            event: '',
            details: unknownShape(),
        },
    ],
});

/**
 * Diagnostic entries from one window, batched. Unlike {@link clientErrorEndpoint}, nothing is
 * deduplicated or capped, so a bug can be traced through code paths that run often.
 */
export const clientDebugLogEndpoint = defineEndpoint({
    path: '/client-debug-log',
    requests: {
        [HttpMethod.Post]: {
            requestData: clientDebugLogRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/** Timings of one named thing (an element's renders, an endpoint's requests) over one window. */
export const perfTimingShape = defineShape({
    /** A tag name, or a request's method and path. */
    name: '',
    count: 0,
    totalMilliseconds: 0,
    maxMilliseconds: 0,
});

export type PerfTiming = typeof perfTimingShape.runtimeType;

/**
 * One window of the frontend's performance, summed by `installClientPerfLog`. Each list holds only
 * the entries that took the most time.
 */
export const clientPerfRequestShape = defineShape({
    windowMilliseconds: 0,
    /** Times the main thread was blocked long enough to drop input, each counted once. */
    stalls: perfTimingShape,
    /** Every element's render calls, by tag name, including the ones not listed in `renders`. */
    totalRenderCount: 0,
    renders: [
        perfTimingShape,
    ],
    requests: [
        perfTimingShape,
    ],
    /** Elements in the document, which climbs over a session when something leaks DOM. */
    domNodeCount: 0,
    /** Seconds since the page loaded. */
    pageAgeSeconds: 0,
    pageUrl: '',
});

/**
 * Frontend performance sink. The app runs as an installed PWA with no devtools to profile in, so
 * the browser ships windows where it was slow here and the backend appends them to the perf log.
 */
export const clientPerfEndpoint = defineEndpoint({
    path: '/client-perf',
    requests: {
        [HttpMethod.Post]: {
            requestData: clientPerfRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/**
 * A freeze of the frontend's main thread, sent by a worker thread because the frozen page can't
 * send anything itself. The activity lists hold what the page did in the seconds before it froze.
 */
export const clientFreezeRequestShape = defineShape({
    /** How long the page has gone without answering, so far or in total. */
    frozenSeconds: 0,
    /** True while the page is still frozen. The last report of a freeze has it false. */
    isOngoing: false,
    totalRenderCount: 0,
    renders: [
        perfTimingShape,
    ],
    requests: [
        perfTimingShape,
    ],
    /** Seconds since the page loaded, at its last answer. */
    pageAgeSeconds: 0,
    pageUrl: '',
});

export type ClientFreezeRequest = typeof clientFreezeRequestShape.runtimeType;

/** Frontend freeze sink. The backend appends each report to the perf log. */
export const clientFreezeEndpoint = defineEndpoint({
    path: '/client-freeze',
    requests: {
        [HttpMethod.Post]: {
            requestData: clientFreezeRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

export const restartDaemonEndpoint = defineEndpoint({
    path: '/daemon/restart',
    requests: {
        [HttpMethod.Post]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/** The user touched the app, which holds off work that waits for them to be away. */
export const userInputEndpoint = defineEndpoint({
    path: '/user-input',
    requests: {
        [HttpMethod.Post]: {
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/**
 * Stamps the folder's owning repo as just used by the logged-in account, and clears its hidden
 * mark.
 */
export const touchRepoEndpoint = defineEndpoint({
    path: '/repos/touch',
    requests: {
        [HttpMethod.Post]: {
            requestData: repoTouchRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/** Adds a repo to the repo list, or touches it if it's already there. */
export const addRepoEndpoint = defineEndpoint({
    path: '/repos/add',
    requests: {
        [HttpMethod.Post]: {
            requestData: defineShape({
                path: '',
            }),
            responses: {
                [HttpStatus.Ok]: {
                    responseData: defineShape({
                        repos: [savedRepoShape],
                        isNew: false,
                    }),
                },
            },
        },
    },
});

/**
 * Stops and archives the account's open threads in the folder's owning repo and hides it from the
 * sidebar. Opening a new thread, restoring one, {@link touchRepoEndpoint}, or
 * {@link unhideRepoEndpoint} shows it again. Search still includes hidden folders.
 */
export const hideRepoEndpoint = defineEndpoint({
    path: '/repos/hide',
    requests: {
        [HttpMethod.Post]: {
            requestData: repoTouchRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/** Undoes {@link hideRepoEndpoint}. */
export const unhideRepoEndpoint = defineEndpoint({
    path: '/repos/unhide',
    requests: {
        [HttpMethod.Post]: {
            requestData: repoTouchRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/**
 * Drops a saved repo, and the worktrees listed under it, from the folder list. Nothing on disk
 * changes, and a folder that isn't a saved repo is a no-op.
 */
export const removeRepoEndpoint = defineEndpoint({
    path: '/repos/remove',
    requests: {
        [HttpMethod.Post]: {
            requestData: repoTouchRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/** Shows a folder in the file manager on the machine running the server. */
export const revealRepoEndpoint = defineEndpoint({
    path: '/repos/reveal',
    requests: {
        [HttpMethod.Post]: {
            requestData: repoTouchRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: okResponseShape,
                },
            },
        },
    },
});

/**
 * A comment the reviewer wrote on a diff line, stored in the manual review state file so its
 * verdict posts it alongside the comments typed into the code.
 */
export const reviewCommentShape = defineShape({
    id: '',
    /** Relative to the top of the checkout. */
    path: '',
    /**
     * 1-based working-tree line, or `0` for a comment on the whole file (used for images and
     * binaries, which have no lines).
     */
    line: 0,
    /** Markdown. */
    body: '',
});

export type ReviewComment = typeof reviewCommentShape.runtimeType;

export const checkPathEndpoint = defineEndpoint({
    path: '/paths/check',
    requests: {
        [HttpMethod.Post]: {
            requestData: pathRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: pathCheckResponseShape,
                },
            },
        },
    },
});

export const createPathEndpoint = defineEndpoint({
    path: '/paths/create',
    requests: {
        [HttpMethod.Post]: {
            requestData: pathRequestShape,
            responses: {
                [HttpStatus.Ok]: {
                    responseData: pathCreateResponseShape,
                },
            },
        },
    },
});

export const ptyWebSocket = defineWebSocket({
    path: '/pty',
    clientMessage: ptyClientMessageShape,
    hostMessage: stringMessageShape,
    searchParams: {
        folder: defineShape(''),
        kind: enumShape(PaneKind),
        /**
         * Which session tab within this folder+kind to attach to. Empty resolves to the folder's
         * first session, so a client predating multi-session (or one whose session list hasn't
         * loaded yet) lands on the same PTY it always did.
         */
        sessionId: defineShape(''),
        /**
         * Max scrollback lines this client wants replayed on attach, as a decimal string (search
         * params are strings). The backend truncates the pane's buffered scrollback to the last N
         * lines before sending it, so a client that keeps a small xterm buffer doesn't pay to
         * transfer and process history it will immediately discard. Empty or invalid means "no
         * client limit" and the full buffered scrollback is replayed.
         */
        scrollbackLimit: defineShape(''),
        /**
         * The terminal's default foreground and background, as six hex digits each with no leading
         * `#` (a `#` would start a URL fragment). The host hands them to the daemon, which answers
         * a pty's OSC 10 / 11 color queries with them — see `answerColorQueries` in `pty-pool.ts`
         * for why the reply can't come from the browser. Empty means "don't answer those queries".
         */
        foreground: defineShape(''),
        background: defineShape(''),
    },
});

export const agentStormService = defineApi({
    apiName: 'agent-storm',
    endpoints: [
        settingsEndpoint,
        folderSettingsEndpoint,
        folderSettingsApprovalEndpoint,
        folderSettingsOpenEndpoint,
        pluginsEndpoint,
        pluginDecisionEndpoint,
        pluginCodeEndpoint,
        pluginCallEndpoint,
        uiLayoutEndpoint,
        tabLayoutSaveEndpoint,
        activityBarSaveEndpoint,
        rememberedSelectionSaveEndpoint,
        hiddenPullRequestSaveEndpoint,
        foldersEndpoint,
        folderTrustEndpoint,
        updateCheckEndpoint,
        installUpdateEndpoint,
        switchUpdateEndpoint,
        onboardingEndpoint,
        startAtLoginEndpoint,
        githubLoginEndpoint,
        restartPaneEndpoint,
        paneInputEndpoint,
        sessionListEndpoint,
        sessionCreateEndpoint,
        sessionRenameEndpoint,
        sessionCloseEndpoint,
        sessionScopeMoveEndpoint,
        clientErrorEndpoint,
        clientDebugLogEndpoint,
        clientPerfEndpoint,
        clientFreezeEndpoint,
        restartDaemonEndpoint,
        userInputEndpoint,
        touchRepoEndpoint,
        addRepoEndpoint,
        hideRepoEndpoint,
        unhideRepoEndpoint,
        removeRepoEndpoint,
        revealRepoEndpoint,
        checkPathEndpoint,
        createPathEndpoint,
        pushKeyEndpoint,
        pushSubscribeEndpoint,
        pushUnsubscribeEndpoint,
        pushTestEndpoint,
        authStatusEndpoint,
        authSetupEndpoint,
        authLoginEndpoint,
        authLogoutEndpoint,
        changePasswordEndpoint,
        usersEndpoint,
        createUserEndpoint,
        updateUserEndpoint,
        resetUserPasswordEndpoint,
        deleteUserEndpoint,
    ],
    webSockets: [
        ptyWebSocket,
        pluginEventsWebSocket,
        notificationsWebSocket,
    ],
});

export const defaultSettings = settingsShape.default;

/**
 * Derived directly from {@link settingsJsonSchema} via `json-schema-to-ts` so the runtime shape, the
 * settings modal's form schema, and this TypeScript type are all driven from the same definition.
 */
export type Settings = SchemaShapeToType<
    typeof settingsJsonSchema,
    Omit<FromSchemaDefaultOptions, 'keepDefaultedPropertiesOptional'>
>;
export type SavedRepo = typeof savedRepoShape.runtimeType;
export type FolderInfo = typeof folderInfoShape.runtimeType;
export type PaneSessionStatus = typeof paneSessionStatusShape.runtimeType;
export type UpdateStatus = typeof updateStatusResponseShape.runtimeType;
export type OnboardingStatus = typeof onboardingStatusShape.runtimeType;
export type GitHubLogin = typeof githubLoginShape.runtimeType;
export type SessionMeta = typeof sessionMetaShape.runtimeType;
export type FolderSessions = typeof folderSessionsShape.runtimeType;
export type PaneStatuses = typeof paneStatusesShape.runtimeType;
export type PullRequestRef = typeof pullRequestRefShape.runtimeType;
export type PullRequestBranch = typeof pullRequestBranchShape.runtimeType;
export type GitHubPr = typeof gitHubPrShape.runtimeType;
export type GitHubComment = typeof gitHubCommentShape.runtimeType;
export type GitHubReviewThread = typeof gitHubReviewThreadShape.runtimeType;
export type GitHubReview = typeof gitHubReviewShape.runtimeType;
export type GitHubReviewRequest = typeof gitHubReviewRequestShape.runtimeType;
export type GitHubCheck = typeof gitHubCheckShape.runtimeType;
export type GitHubReactionGroup = typeof gitHubReactionGroupShape.runtimeType;
export type ReviewQueuePr = typeof reviewQueuePrShape.runtimeType;
export type ReviewQueue = typeof reviewQueueResponseShape.runtimeType;
export type ReviewPr = typeof reviewPrShape.runtimeType;
export type ReviewRequestEvent = typeof reviewRequestEventShape.runtimeType;
export type PushEvent = typeof pushEventShape.runtimeType;
