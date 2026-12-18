import {
    buildPluginOnboardingStepId,
    type NotificationType,
    type PaneKind,
    type SchemaSettingKey,
    type SessionMeta,
    type Settings,
    type SplitEdge,
    type TabState,
} from '@agent-storm/common';
import {assertWrap} from '@augment-vir/assert';
import {getEnumValues, type PartialWithUndefined, type SelectFrom} from '@augment-vir/common';
import {type HtmlInterpolation, type ObservableBase} from 'element-vir';
import {defineShape, type Shape} from 'object-shape-tester';
import {type ViraIconSvg, type ViraMenuItemEntry, type ViraThemeClient} from 'vira';
import {type FolderDataObservable} from './folder-data.js';
import {type FolderSessionsObservable} from './folder-sessions.js';
import {type KeyboardShortcut, type ShortcutAction} from './keyboard-shortcuts.js';
import {type HourCycle, type Setting} from './local-storage-client.js';
import {type PaneRestartsObservable} from './pane-restarts.js';
import {type PluginRegistryObservable} from './plugin-registry.js';
import {
    type PluginSettingFields,
    type PluginSettingsDefinition,
    type PluginSettingValues,
} from './plugin-settings.js';
import {type ScreenSize} from './screen-size.js';
import {type TabLayout} from './tab-layout.js';
import {type UiLayoutObservable} from './ui-layout.js';

/** Turns the latest stored value into the next one. */
export type ValueUpdate<Value> = (current: Readonly<Value>) => Value;

/** A built-in destination for settings and deep links. */
export enum SettingsSection {
    General = 'general',
    Typography = 'typography',
    Terminal = 'terminal',
    KeyboardShortcuts = 'keyboard-shortcuts',
    Activities = 'activities',
    Plugins = 'plugins',
    Ai = 'ai',
    Folders = 'folders',
    Notifications = 'notifications',
    /** Shown only while a plugin's section shows in it. */
    Bots = 'bots',
    Forges = 'forges',
    Maintenance = 'maintenance',
    Account = 'account',
    Users = 'users',
}

export enum SettingsGroup {
    Preferences = 'Preferences',
    Automation = 'AI & automation',
    Workspace = 'Workspace',
    Connections = 'Connections',
    System = 'System',
}

/** Omit both destinations to keep a section in the Plugins directory. */
export type SettingsPlacement =
    | Readonly<{
          coreSection: SettingsSection;
          navigation?: undefined;
      }>
    | Readonly<{
          coreSection?: undefined;
          navigation?:
              | Readonly<{
                    group: SettingsGroup;
                    icon: ViraIconSvg;
                }>
              | undefined;
      }>;

/** Details come from the opener via createSettingsTarget. */
export type SettingsSectionContribution<Details = undefined> = Readonly<{
    /** Prefixed by the owning plugin's id, so no two plugins' sections can collide. */
    id: string;
    pluginId: string;
    label: string;
    /** Matched by the nav search, beside the section's label and its rows' text. */
    searchTerms: ReadonlyArray<string>;
}> &
    PartialWithUndefined<{
        /** Titles the card of the section's schema settings, for a section with more cards. */
        schemaCardTitle: string;
        /** The settings shown as rows built from their schemas, in order. */
        schemaKeys: ReadonlyArray<SchemaSettingKey>;
        /**
         * The section only changes settings each account owns, so a member sees it too. Omitted,
         * only an admin does.
         */
        isPerAccount: boolean;
        /**
         * What the page's "Restore defaults" button checks and does. Omitted, it restores
         * `schemaKeys`.
         */
        defaults: Readonly<{
            isModified(settings: Readonly<Settings>): boolean;
            restore: ValueUpdate<Settings>;
        }>;
        /** Custom content can place its schema rows using schemaRows. */
        render(
            params: Readonly<{
                context: AppContext;
                settings: Readonly<Settings>;
                details: Details | undefined;
                /**
                 * The folder picked on the Folders page, undefined for defaults. Only set for
                 * sections placed on the Folders page.
                 */
                folder: string | undefined;
                schemaRows: HtmlInterpolation;
                changeSettings(update: ValueUpdate<Settings>): void;
            }>,
        ): HtmlInterpolation;
    }> &
    SettingsPlacement;

/** Any settings section, as registries hold them. */
export type AnySettingsSectionContribution = SettingsSectionContribution<any>;

/** Types a plugin's settings section and prefixes its id with the plugin's. */
export function defineSettingsSection<Details = undefined>({
    name,
    ...section
}: Readonly<
    Omit<SettingsSectionContribution<Details>, 'id' | keyof SettingsPlacement> &
        SettingsPlacement & {
            name: string;
        }
>): SettingsSectionContribution<Details> {
    return {
        ...section,
        id: `${section.pluginId}:${name}`,
    };
}

/**
 * A screen a plugin adds to first-run setup. Setup shows it while the plugin's server part lists
 * the step with the same `name` in its `onboardingSteps` and that step isn't done.
 */
export type OnboardingStepContribution = Readonly<{
    /** Prefixed by the owning plugin's id, like a settings section's. */
    id: string;
    title: string;
    /** Shown in place of `render` once the step is done, or under it with `showsScreenWhenDone`. */
    doneText: string;
    /** Keeps the screen once the step is done, for a screen that shows what the user picked. */
    showsScreenWhenDone?: boolean | undefined;
    render(
        params: Readonly<{
            context: AppContext;
            /** Reads the steps again, such as after the screen saves what makes its step done. */
            refreshStatus(): Promise<void>;
        }>,
    ): HtmlInterpolation;
}>;

/** Types a plugin's setup screen and prefixes its id with the plugin's. */
export function defineOnboardingStep({
    pluginId,
    name,
    ...step
}: Readonly<
    Omit<OnboardingStepContribution, 'id'> & {
        pluginId: string;
        name: string;
    }
>) {
    return {
        ...step,
        id: buildPluginOnboardingStepId({
            pluginId,
            name,
        }),
    } satisfies OnboardingStepContribution;
}

/**
 * Where the Settings modal is open: a core {@link SettingsSection}, or a plugin's section by its id.
 * An id with no section, like one from a plugin since turned off, opens Appearance.
 */
export type SettingsTarget = Readonly<{
    section: string;
}> &
    PartialWithUndefined<{
        /** The folder the Folders section edits. */
        folder: string;
        /** The id of the plugin the Plugins section shows. */
        plugin: string;
        /** Handed to the plugin section's `render`. */
        details: unknown;
    }>;

/** Opens a plugin's section with details its `render` reads. */
export function createSettingsTarget<Details>({
    section,
    details,
}: Readonly<{
    section: SettingsSectionContribution<Details>;
    details: Details | undefined;
}>) {
    return {
        section: section.id,
        details,
    } satisfies SettingsTarget;
}

/**
 * Marks Build threads as a priority for reasons outside the app, such as a ticket the thread's
 * branch names being in a list the user tracks elsewhere. It only changes what the sidebar shows,
 * not the thread's own priority setting.
 */
export type PriorityReasonSource = Readonly<{
    /**
     * Why the thread whose title, folder name, branch, and PR title are `names` is a priority, as
     * sentences for its flag's tooltip. Empty when it isn't one.
     */
    findReasons(
        params: Readonly<{
            names: ReadonlyArray<string>;
            context: AppContext;
        }>,
    ): ReadonlyArray<string>;
}>;

/** Adds entries to the right-click menu of each folder in the Build sidebar. */
export type FolderMenuSource = Readonly<{
    /**
     * The entries for the folder at `folder`, a repo root. An entry's `onClick` that throws shows
     * its error in the sidebar.
     */
    findEntries(
        params: Readonly<{
            folder: string;
            context: AppContext;
        }>,
    ): ReadonlyArray<ViraMenuItemEntry>;
}>;

export type NavigateOptions = PartialWithUndefined<{
    /**
     * Replaces the current history entry instead of adding one, so Back skips the route being left,
     * such as a draft that no longer exists. An Activity tab keeps no history, so it ignores this.
     */
    replace: boolean;
}>;

/**
 * `vir-app`'s state, handed to every element below it. A new object on each `vir-app` render, so
 * elements given it re-render when any of its observables change.
 */
export type AppContext = Readonly<{
    screenSize: ScreenSize;
    /** This browser's Clock setting, for `formatLocalTime`. */
    hourCycle: HourCycle | undefined;
    folderData: FolderDataObservable;
    themeClient: Readonly<ViraThemeClient>;
    /**
     * Selects a route, starting with an activity id, in whatever shows this context: the window's
     * URL, or an Activity tab's own.
     */
    navigate(paths: ReadonlyArray<string>, options?: Readonly<NavigateOptions> | undefined): void;
    /** Every activity, in the strip's default order. */
    activities: ReadonlyArray<AnyActivityDefinition>;
    /** Each activity's state, keyed by activity id. */
    activityStates: Readonly<Record<string, unknown>>;
    /** Every pane a pane group's tab can hold, in the new-tab menu's order. */
    panes: ReadonlyArray<AnyPaneDefinition>;
    /** Every plugin's per-pane-group state, which each pane group runs. */
    paneGroupExtensions: ReadonlyArray<AnyPaneGroupExtension>;
    /** Every plugin's page of the Settings modal. */
    settingsSections: ReadonlyArray<AnySettingsSectionContribution>;
    /** Every plugin's first-run setup screens. */
    onboardingSteps: ReadonlyArray<OnboardingStepContribution>;
    /** Every plugin's keyboard shortcut actions, listed in the Keyboard shortcuts section. */
    shortcutActions: ReadonlyArray<ShortcutAction>;
    /** Every plugin's notification types, listed in the Notifications section. */
    notificationTypes: ReadonlyArray<NotificationType>;
    /** Every plugin's reasons for flagging Build threads as a priority. */
    priorityReasonSources: ReadonlyArray<PriorityReasonSource>;
    /** Every plugin's entries for the Build sidebar's folder menus. */
    folderMenuSources: ReadonlyArray<FolderMenuSource>;
    /** Set inside an Activity tab, which can't hold another and doesn't touch remembered selections. */
    isInActivityTab: boolean;
    /**
     * Inside an Activity tab, whether its activity's sidebar is hidden and how to change that, for
     * a toggle in the activity's content. Undefined elsewhere.
     */
    activityTabSidebar: ActivityTabSidebar | undefined;
    /**
     * Renders an Activity tab's activity. `vir-app` supplies it because the activities' elements
     * import the pane groups that hold Activity tabs.
     */
    renderActivityTab(
        params: Readonly<{
            paths: ReadonlyArray<string>;
            navigate(paths: ReadonlyArray<string>): void;
            sidebar: ActivityTabSidebar;
        }>,
    ): HtmlInterpolation;
    paneRestarts: PaneRestartsObservable;
    /** The server's tab layouts and vertical tab bar, shared by every window. */
    uiLayout: UiLayoutObservable;
    /** Opens Settings at `target`, or where this window last left it when `target` is undefined. */
    openSettings(target: SettingsTarget | undefined): void;
    /** Every plugin, running or not, and the user's choices for them. */
    plugins: PluginRegistryObservable;
    /**
     * The values of the plugin's `settings`, each the user's stored value or its default. They
     * follow the user's settings, so an element given this context re-renders when one changes.
     */
    readPluginSettings<Fields extends PluginSettingFields>(
        plugin: Readonly<{
            id: string;
            settings?: PluginSettingsDefinition<Fields> | undefined;
        }>,
    ): PluginSettingValues<Fields>;
    /**
     * `action`'s shortcuts on this platform: the user's own or its defaults. They follow the user's
     * settings, like `readPluginSettings`.
     */
    readShortcuts(
        action: Readonly<SelectFrom<ShortcutAction, {id: true; defaults: true}>>,
    ): ReadonlyArray<KeyboardShortcut>;
}>;

/** An Activity tab's choice to show or hide its activity's sidebar. */
export type ActivityTabSidebar = Readonly<{
    isHidden: boolean;
    setHidden(isHidden: boolean): void;
}>;

/** The parts of the context that are the same objects for the app's whole life. */
export type AppServices = SelectFrom<
    AppContext,
    {folderData: true; paneRestarts: true; uiLayout: true; themeClient: true}
>;

/** An activity's part of the route: the path segments after its id. */
export type ActivityRoute = Readonly<{
    subPaths: ReadonlyArray<string>;
    /** Selects `subPaths` within the activity, wherever this route is shown. */
    navigate(
        subPaths: ReadonlyArray<string>,
        options?: Readonly<NavigateOptions> | undefined,
    ): void;
}>;

export type ActivityParams<State> = Readonly<{
    context: AppContext;
    /** The value of the activity's `createState`, the same object for the window's whole life. */
    state: State;
}>;

export type ActivityRouteParams<State> = ActivityParams<State> &
    Readonly<{
        route: ActivityRoute;
    }>;

export type ActivitySubPathsParams<State> = ActivityParams<State> &
    Readonly<{
        subPaths: ReadonlyArray<string>;
    }>;

/** A list beside an activity's content that selects what the content shows. */
export type ActivitySidebar<State> = Readonly<{
    /** Where the sidebar's width is stored. */
    widthSetting: Readonly<Setting<number>>;
    render(params: ActivityRouteParams<State>): HtmlInterpolation;
}>;

/**
 * One activity: a vertical tab in the strip left of the sidebar, selected by the first segment of
 * the URL.
 */
export type ActivityDefinition<State = undefined> = Readonly<{
    /** The activity's first URL path segment, which its stored settings are also keyed by. */
    id: string;
    label: string;
    /** Whether the activity is on until the user chooses otherwise. */
    isEnabledByDefault: boolean;
    /**
     * Titles the mobile modal that holds the activity strip and the sidebar. Undefined for an
     * activity that shows the strip inline on mobile instead.
     */
    mobileMenuTitle: string | undefined;
    /** Undefined for an activity whose content fills the whole area. */
    sidebar: ActivitySidebar<State> | undefined;
    /**
     * Keeps the content mounted, hidden, while another activity shows, once it has shown once. Set
     * for content holding live terminals, which unmounting would tear down.
     */
    isKeptMounted: boolean;
    render(
        params: ActivityRouteParams<State> &
            Readonly<{
                isShown: boolean;
            }>,
    ): HtmlInterpolation;
}> &
    PartialWithUndefined<{
        /**
         * Called once per window. Omitted, the activity's state is `undefined`. Each `Observable`
         * directly in the returned object re-renders the app when it changes, so the `find*` and
         * `render*` callbacks see its new value.
         */
        createState(): State;
        /** Shown after the label once known, like the number of PRs waiting on review. */
        findCount(params: ActivityParams<State>): number | undefined;
        /**
         * Which of the {@link PaneAttention} values of tabs in the pane groups of `scope`, as passed
         * to `VirPaneGroup`, mark the activity's tab. Omitted, none do.
         */
        findShownPaneAttentions(scope: string | undefined): ReadonlyArray<PaneAttention>;
        /** Where the activity goes when opened with nothing selected: what it last had selected. */
        findRestoredSubPaths(params: ActivityParams<State>): ReadonlyArray<string> | undefined;
        /** Where to go instead when `subPaths` can't be valid. Pushed, so Back returns to it. */
        findRedirect(params: ActivitySubPathsParams<State>): ReadonlyArray<string> | undefined;
        /** Follows the app name in the window title while the activity shows. */
        findTitle(params: ActivitySubPathsParams<State>): string | undefined;
        /** The activity's columns on the Dashboard, which are shown with nothing selected. */
        renderInDashboard(params: ActivityRouteParams<State>): ReadonlyArray<HtmlInterpolation>;
        /**
         * Starts work that lasts as long as the app, whether or not the activity shows. Returns its
         * remover.
         */
        startWithApp(
            params: Readonly<{
                services: AppServices;
                state: State;
                /** Selects `subPaths` within the activity in the window's URL. */
                navigate(subPaths: ReadonlyArray<string>): void;
            }>,
        ): () => void;
    }>;

/**
 * Types an activity, inferring its state from `createState`. Activities are registered by the
 * frontend host, not by this call.
 */
export function defineActivity<State = undefined>(definition: ActivityDefinition<State>) {
    return definition;
}

/** Any activity, as registries hold them. */
export type AnyActivityDefinition = ActivityDefinition<any>;

/**
 * Whether an activity is on. A turned-off activity has no vertical tab, no new-tab entry, and its
 * URL redirects.
 */
export function isActivityEnabled(
    context: SelectFrom<AppContext, {uiLayout: true}>,
    activity: SelectFrom<AnyActivityDefinition, {id: true; isEnabledByDefault: true}>,
) {
    return (
        context.uiLayout.value.layout?.enabledActivities[activity.id] ?? activity.isEnabledByDefault
    );
}

/** When a pane group renders a tab's pane. */
export enum PaneMounting {
    /** Only while the tab is on screen. */
    WhileDisplayed = 'whileDisplayed',
    /** From the first time the tab is on screen, so it keeps its scroll position and selection. */
    OnceDisplayed = 'onceDisplayed',
    /** Whenever the tab is in the layout. */
    Always = 'always',
}

/** A session tab's terminal session. */
export type SessionTab = Readonly<{
    kind: PaneKind;
    session: Readonly<SessionMeta>;
}>;

export type NewTabRequest = Readonly<{
    kind: string;
    /** Undefined on mobile, which has no groups of its own. */
    groupId: string | undefined;
    state?: Readonly<TabState> | undefined;
    /** Splits the tab off on this edge of its group instead of adding it to the group's strip. */
    splitEdge?: SplitEdge | undefined;
}>;

/** What a pane group's parent hands each extension, by the extension's id. */
export type PaneGroupExtensionInputs = Readonly<Record<string, unknown>>;

/** What a pane group knows about itself and hands to each tab's pane. */
export type PaneGroupView = Readonly<{
    folder: string;
    /** The pane group's `scope` input. Undefined for the folder's own pane group. */
    scope: string | undefined;
    context: AppContext;
    /** True when the pane group is the user's currently focused folder. */
    isActive: boolean;
    isMobile: boolean;
    layout: Readonly<TabLayout>;
    extensionInputs: PaneGroupExtensionInputs;
    /**
     * Each extension's per-pane-group state, by the extension's id. Read it with
     * `findExtensionRun`.
     */
    extensionRuns: Readonly<Record<string, ObservableBase>>;
    writeLayout(change: (current: Readonly<TabLayout>) => Readonly<TabLayout>): void;
    openNewTab(params: NewTabRequest): Promise<void>;
    /** The session whose terminal grabs focus when it mounts. */
    sessionToFocus: string | undefined;
    focusedTabId: string | undefined;
}>;

/**
 * State a plugin keeps beside each pane group's tabs, for work that must run whether or not any of
 * the plugin's panes shows. A pane group re-renders when its `Run` changes and destroys it with the
 * group.
 */
export type PaneGroupExtension<
    Inputs = undefined,
    Run extends ObservableBase = ObservableBase,
> = Readonly<{
    /** Keys the extension's inputs and run on the pane group. */
    id: string;
    create(
        params: Readonly<{
            folder: string;
            /**
             * Keys this group's tabs in `context.uiLayout`. Differs from `folder` for a scoped
             * group, such as a Build thread's.
             */
            layoutKey: string;
            context: AppContext;
            folderSessions: FolderSessionsObservable;
        }>,
    ): Run;
    /** Run from each pane group render, once its displayed tabs are known. */
    sync(
        params: Readonly<{
            run: Run;
            inputs: Inputs | undefined;
            view: PaneGroupView;
            displayedTabIds: ReadonlyArray<string>;
            /** The tabs that had been displayed before this render. */
            shownTabIds: ReadonlyArray<string>;
            /** The folder branch's PR, as the folder list last saw it. */
            prUrl: string | undefined;
            /** The folder's checked-out branch, as the folder list last saw it. */
            branchName: string | undefined;
        }>,
    ): void;
}>;

/** Any pane group extension, as registries hold them. */
export type AnyPaneGroupExtension = PaneGroupExtension<any, any>;

/** The pane group's state for `extension`. */
export function findExtensionRun<Run extends ObservableBase>(
    {extensionRuns}: Readonly<SelectFrom<PaneGroupView, {extensionRuns: true}>>,
    extension: PaneGroupExtension<any, Run>,
) {
    return assertWrap.isDefined(extensionRuns[extension.id]) satisfies ObservableBase as Run;
}

/** What the pane group's parent passed `extension`, if anything. */
export function findExtensionInputs<Inputs>(
    {extensionInputs}: Readonly<SelectFrom<PaneGroupView, {extensionInputs: true}>>,
    extension: PaneGroupExtension<Inputs, any>,
) {
    return extensionInputs[extension.id] satisfies unknown as Inputs | undefined;
}

/** One tab's pane, as its definition renders it. */
export type PaneRenderParams<TabStateShape extends Shape = typeof noTabStateShape> = PaneGroupView &
    Readonly<{
        tabId: string;
        kind: string;
        /** The tab's own state, read through its pane's `tabStateShape`. */
        tabState: Readonly<TabStateShape['runtimeType']>;
        isDisplayed: boolean;
        /** Set for a session kind's tab, once its session exists. */
        sessionTab: SessionTab | undefined;
    }>;

/** One entry in the new-tab menu. */
export type NewTabEntry<TabStateShape extends Shape = typeof noTabStateShape> = Readonly<{
    label: string;
    /** The new tab's own state. */
    state: Readonly<Partial<TabStateShape['runtimeType']>> | undefined;
}>;

/** The `tabStateShape` of a pane whose tabs keep no state of their own. */
export const noTabStateShape = defineShape({});

/** What a pane's tab waits on the user for, from most to least urgent. */
export enum PaneAttention {
    Question = 'question',
    NewReply = 'newReply',
}

export const paneAttentionPriority = Object.freeze(getEnumValues(PaneAttention));
export const noPaneAttentions = Object.freeze([]);

/** Which end of its group a pane's default tab goes at. */
export enum DefaultTabPosition {
    Start = 'start',
    End = 'end',
}

/** Where a pane's tab goes in a folder's first layout. */
export type DefaultTabPlacement = Readonly<{
    /** The group holding this kind's sessions. */
    group: PaneKind;
    position: DefaultTabPosition;
}>;

/** One kind of pane a pane group's tab can hold. */
export type PaneDefinition<TabStateShape extends Shape = typeof noTabStateShape> = Readonly<{
    /** Stored as the kind of every tab showing the pane. */
    id: string;
    /**
     * Reads each tab's stored state. A key the shape doesn't accept is replaced by the shape's
     * default, so a stored value from an older version can't reach the pane.
     */
    tabStateShape: TabStateShape;
    /** Names a tab with no name of its own. */
    label(
        params: Readonly<{
            tabState: Readonly<TabStateShape['runtimeType']>;
            context: AppContext;
        }>,
    ): string;
    /** The kind's entries in the new-tab menu. */
    newTabEntries(view: PaneGroupView): ReadonlyArray<NewTabEntry<TabStateShape>>;
    icon: ViraIconSvg;
    mounting: PaneMounting;
    isAvailable(view: PaneGroupView): boolean;
    render(params: PaneRenderParams<TabStateShape>): HtmlInterpolation;
}> &
    PartialWithUndefined<{
        /**
         * Where a folder's first layout puts a tab of this pane. Omitted or undefined, the layout
         * has none.
         */
        defaultPlacement(
            params: Readonly<SelectFrom<PaneGroupView, {extensionInputs: true}>>,
        ): DefaultTabPlacement | undefined;
        /**
         * Replaces the tab's `icon`, such as with the tab's own status. The tab strip doesn't
         * re-render when the pane's data changes, so render an element that watches that data.
         */
        renderTabIcon(
            params: Readonly<{
                tabState: Readonly<TabStateShape['runtimeType']>;
                context: AppContext;
            }>,
        ): HtmlInterpolation;
        /**
         * Replaces `label` on a tab the user hasn't named. Like `renderTabIcon`, render an element
         * that watches the data the label comes from.
         */
        renderTabLabel(
            params: Readonly<{
                tabState: Readonly<TabStateShape['runtimeType']>;
                context: AppContext;
            }>,
        ): HtmlInterpolation;
        /**
         * Marks the tab's activity in the strip left of the sidebar, whether or not the tab is
         * open.
         */
        findAttention(
            params: Readonly<{
                tabState: Readonly<TabStateShape['runtimeType']>;
                context: AppContext;
            }>,
        ): PaneAttention | undefined;
        /**
         * Runs before the tab's content is thrown away: when the user closes the tab from its menu,
         * or another pane opens something else in it. Returning false keeps the content, such as
         * when the user declines to throw away unsaved work.
         */
        confirmClose(
            params: Readonly<{
                tabId: string;
                tabState: Readonly<TabStateShape['runtimeType']>;
                context: AppContext;
            }>,
        ): boolean;
        /** Extra entries in the tab's right-click menu, between Rename and Close. */
        menuEntries(
            params: Readonly<{
                tabState: Readonly<TabStateShape['runtimeType']>;
                context: AppContext;
            }>,
        ): ReadonlyArray<ViraMenuItemEntry>;
    }>;

/** Any pane definition, as registries hold them. */
export type AnyPaneDefinition = PaneDefinition<any>;

/**
 * One plugin: everything it adds to the app. A built-in plugin is listed by the frontend host. An
 * external plugin's browser entry default-exports one, whose ids must match its manifest's.
 */
export type PluginDefinition<Fields extends PluginSettingFields = PluginSettingFields> = Readonly<{
    /**
     * Unique across every plugin. The user's choices for the plugin, and its settings' values, are
     * stored by it.
     */
    id: string;
    name: string;
    description: string;
}> &
    PartialWithUndefined<{
        activities: ReadonlyArray<AnyActivityDefinition>;
        panes: ReadonlyArray<AnyPaneDefinition>;
        paneGroupExtensions: ReadonlyArray<AnyPaneGroupExtension>;
        settingsSections: ReadonlyArray<AnySettingsSectionContribution>;
        /** Screens the plugin adds to first-run setup, each paired with a server part step. */
        onboardingSteps: ReadonlyArray<OnboardingStepContribution>;
        /**
         * What the plugin lets the user trigger from the keyboard. The Keyboard shortcuts section
         * of the Settings modal lists them. Read their current shortcuts with the context's
         * `readShortcuts`.
         */
        shortcutActions: ReadonlyArray<ShortcutAction>;
        /**
         * What the plugin's server part can notify the user of with `host.notify`. The
         * Notifications section of the Settings modal lists them.
         */
        notificationTypes: ReadonlyArray<NotificationType>;
        /** Reasons to flag Build threads as a priority, shown in the flag's tooltip. */
        priorityReasonSources: ReadonlyArray<PriorityReasonSource>;
        /** Entries for the right-click menu of each folder in the Build sidebar. */
        folderMenuSources: ReadonlyArray<FolderMenuSource>;
        /**
         * Typed settings the Settings modal renders a form for. Read them with the context's
         * `readPluginSettings`.
         */
        settings: PluginSettingsDefinition<Fields> & SettingsPlacement;
    }>;

/**
 * Types a plugin, inferring the types of its settings' values. Plugins are registered by the
 * frontend host or the plugins folder, not this call.
 */
export function definePlugin<Fields extends PluginSettingFields = PluginSettingFields>(
    definition: PluginDefinition<Fields>,
) {
    return definition;
}
