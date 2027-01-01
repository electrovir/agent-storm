// cspell:words mkdirs

import {
    activityBarSaveEndpoint,
    addRepoEndpoint,
    agentStormService,
    authCsrfOption,
    authLoginEndpoint,
    authLogoutEndpoint,
    authSetupEndpoint,
    authStatusEndpoint,
    canAccessFolder,
    canAccessPane,
    changePasswordEndpoint,
    checkPathEndpoint,
    clientDebugLogEndpoint,
    clientErrorEndpoint,
    clientFreezeEndpoint,
    clientPerfEndpoint,
    coreEventsApi,
    createPathEndpoint,
    createUserEndpoint,
    deleteUserEndpoint,
    foldersEndpoint,
    folderSettingsApprovalEndpoint,
    folderSettingsEndpoint,
    folderSettingsOpenEndpoint,
    FolderTrustDecision,
    folderTrustEndpoint,
    getMemberAccess,
    githubLoginEndpoint,
    hiddenPullRequestSaveEndpoint,
    hideRepoEndpoint,
    installUpdateEndpoint,
    isInAudience,
    notificationsWebSocket,
    onboardingEndpoint,
    paneInputEndpoint,
    PaneKind,
    parsePaneGroupKey,
    pluginCallEndpoint,
    pluginCodeEndpoint,
    pluginDecisionEndpoint,
    pluginEventsHeartbeatEvent,
    pluginEventsHeartbeatInterval,
    pluginEventsWebSocket,
    pluginsEndpoint,
    ptyWebSocket,
    pushKeyEndpoint,
    pushSubscribeEndpoint,
    pushTestEndpoint,
    pushUnsubscribeEndpoint,
    rememberedSelectionSaveEndpoint,
    removeRepoEndpoint,
    resetUserPasswordEndpoint,
    restartDaemonEndpoint,
    restartPaneEndpoint,
    revealRepoEndpoint,
    sessionCloseEndpoint,
    sessionCreateEndpoint,
    sessionListEndpoint,
    sessionRenameEndpoint,
    sessionScopeMoveEndpoint,
    settingsEndpoint,
    startAtLoginEndpoint,
    switchUpdateEndpoint,
    tabLayoutSaveEndpoint,
    touchRepoEndpoint,
    uiLayoutEndpoint,
    unhideRepoEndpoint,
    updateCheckEndpoint,
    updateUserEndpoint,
    userInputEndpoint,
    usersEndpoint,
    type PublicUser,
    type Settings,
} from '@agent-storm/common';
import {assertWrap, check} from '@augment-vir/assert';
import {
    convertByteSize,
    extractErrorMessage,
    getObjectTypedEntries,
    HttpMethod,
    HttpStatus,
    log,
    typedObjectFromEntries,
} from '@augment-vir/common';
import {type WebSocketHostMessageType} from '@rest-vir/api';
import {
    attachApi,
    createApiImplementor,
    implementApi,
    silentServerLogger,
    type ServerRequest,
} from '@rest-vir/host';
import {defaultPorts, PortEnvVar, readEnvPort} from 'agent-storm';
import {
    createPrivateUserDataDir,
    currentFileManagerName,
    findFolderRefusal,
    findFolderTrust,
    findTrustingFolder,
    isReviewFolder,
    manualReviewSkillDir,
    manualReviewStatePath,
    normalizePath,
    parseReviewFolder,
    readFolderTrustLists,
    readManualReviewFileSnapshot,
    readTrustedReviewSources,
    refuseFolderTrust,
    revealInFileManager,
    saveFolderTrust,
} from 'agent-storm-util';
import {resolveCsrfHeaderName} from 'auth-vir';
import {getNowInUtcTimezone, toUtcIsoString} from 'date-vir';
import fastify, {type FastifyInstance} from 'fastify';
import {appendFileSync, renameSync, statSync} from 'node:fs';
import {appendFile, mkdir, stat} from 'node:fs/promises';
import {EndpointAccess, findRouteAccess, isRequestAllowed, isRouteAllowed} from './access.js';
import {hasSavedRepoPath, loadAppStateSnapshot, updateAppState} from './app-state.js';
import {initAuth, removeSetupCode, verifySetupCode} from './auth.js';
import {startConfigBackupLoop} from './config-backup.js';
import {
    attachPane,
    killLegacyPanes,
    killPaneSession,
    restartPane,
    shutdownDaemon,
    type PaneAttachment,
} from './daemon/daemon-client.js';
import {ensureDaemon, waitForDaemonGone} from './daemon/ensure-daemon.js';
import {
    appendDebugLog,
    logPluginCallDebug,
    pruneDebugLogs,
    startGhCallDebugLog,
    startRequestDebugLog,
} from './debug-log.js';
import {
    clientErrorLogPath,
    failedPaneInputsPath,
    folderActivityPath,
    legacyFolderActivityPath,
    legacyReviewsDir,
    legacySessionStorePath,
    serverLogPath,
    sessionStorePath,
    userTempDir,
} from './file-paths.js';
import {
    ActivityKind,
    addRepo,
    addRepoActivity,
    forgetActivity,
    loadFolderActivity,
    recordActivity,
    touchRepo,
} from './folder-activity.js';
import {
    findFolderRepoPath,
    findParentRepoPath,
    getCachedFolders,
    refreshFolderInfoNow,
    refreshFolderMetadata,
    startFolderInfoRefreshLoop,
} from './folder-info.js';
import {
    openFolderSettingsFile,
    readFolderSettingsFiles,
    readFoldersWithSettingsApproval,
    saveFolderSettingsApproval,
} from './folder-settings.js';
import {readFrontendBuildId} from './frontend-build-id.js';
import {readGitHubLogin, startGitHubLogin} from './github-login.js';
import {readTlsOptionsOrServeSetup} from './https-setup-server.js';
import {startLivePaneTracking} from './live-panes.js';
import {createLoginThrottle, readClientAddress} from './login-throttle.js';
import {migratePluginIds} from './migrate-plugin-ids.js';
import {migrateReviewFolders} from './migrate-review-folders.js';
import {
    addPushSubscription,
    readVapidKeys,
    removeNotificationSocket,
    removePushSubscriptions,
    sendDismissedNotifications,
    sendSavedNotifications,
    sendTestPush,
    setNotificationSocket,
} from './notifications.js';
import {
    finishEditedNotificationsStep,
    finishOnboardingSteps,
    migrateOnboardingState,
    readStartAtLoginStatus,
    refreshOnboardingStatus,
    setStartAtLogin,
} from './onboarding.js';
import {adoptOwnerlessRecords} from './ownerless-records.js';
import {sendPaneText} from './pane-launch.js';
import {appendPerfLog, logServerStartup, startServerPerfLog} from './perf-log.js';
import {archiveRepoThreads, createPluginWatchModeReader} from './plugin-folder-hooks.js';
import {
    callPluginServer,
    canUsePlugin,
    readPluginStartupStatuses,
    startPluginServers,
} from './plugin-servers.js';
import {
    readActivePluginCode,
    readPlugins,
    readPluginsRevision,
    savePluginDecision,
} from './plugins.js';
import {getLiveFolderSessionIds, invalidatePaneStatuses} from './pty.js';
import {launcherOriginEnvVar, markReleaseRunning} from './release-build.js';
import {guardRequests} from './request-guards.js';
import {runAsUser} from './request-user.js';
import {serveSandboxedFiles} from './sandboxed-files.js';
import {serveFrontend} from './serve-frontend.js';
import {
    createFolderSession,
    findOrCreateFirstSession,
    getFolderSessions,
    hasFolderSession,
    moveFolderSessionScope,
    reconcileFolderSessions,
    removeFolderSession,
    renameFolderSession,
    resolveSessionId,
} from './sessions.js';
import {migrateLegacyConfigFiles} from './settings-migration.js';
import {
    loadUserSettings,
    patchUserSettings,
    readSettingsRevision,
    saveUserSettings,
} from './settings.js';
import {
    loadUiLayout,
    pruneFolderStates,
    readUiLayoutRevision,
    saveActivityBar,
    saveHiddenPullRequest,
    saveRememberedSelection,
    saveTabLayout,
} from './ui-layout.js';
import {getUpdateStatus, startUpdateInstall, switchToPreparedUpdate} from './update-check.js';
import {recordUserInput} from './user-input.js';
import {createLoginCookies, createLogoutCookies, readRequestUser} from './user-sessions.js';
import {getUserStore, normalizeUsername, UserInputError} from './users-database.js';

/** Past this size the server log is moved to a `.old` copy, so a long session can't fill the disk. */
const maxServerLogBytes = 20_000_000;

await createPrivateUserDataDir();
await mkdir(userTempDir, {
    recursive: true,
});
await markReleaseRunning();

/**
 * Mirror stdout/stderr to `serverLogPath` so the assistant can tail the backend output instead of
 * asking the user to copy/paste console lines. Each start appends after a marker line rather than
 * truncating: `npm start` restarts the server on every file change, which would erase the run being
 * debugged. The original streams keep going to the terminal — we just `appendFileSync` a
 * timestamped copy of each chunk. Wrapped in try/catch so a transient FS error never crashes the
 * backend.
 */
try {
    if (
        (statSync(serverLogPath, {
            throwIfNoEntry: false,
        })?.size || 0) > maxServerLogBytes
    ) {
        renameSync(serverLogPath, `${serverLogPath}.old`);
    }
    appendFileSync(
        serverLogPath,
        `\n=== server started ${toUtcIsoString(getNowInUtcTimezone())} ===\n`,
    );
} catch {
    /* ignore log rotation errors */
}
function mirrorWriteTo<Stream extends NodeJS.WriteStream>(
    original: Stream['write'],
    stream: Stream,
): Stream['write'] {
    return ((chunk: unknown, ...rest: unknown[]) => {
        try {
            if (check.isString(chunk) || chunk instanceof Buffer) {
                appendFileSync(
                    serverLogPath,
                    `[${toUtcIsoString(getNowInUtcTimezone())}] ${check.isString(chunk) ? chunk : chunk.toString()}`,
                );
            }
        } catch {
            /* ignore mirror-write errors */
        }
        return (original as (...args: unknown[]) => boolean).call(stream, chunk, ...rest);
    }) as Stream['write'];
}
process.stdout.write = mirrorWriteTo(process.stdout.write.bind(process.stdout), process.stdout);
process.stderr.write = mirrorWriteTo(process.stderr.write.bind(process.stderr), process.stderr);

/** Comes from `packages/scripts/src/start.script.ts` via env. */
const port = readEnvPort(PortEnvVar.Backend) ?? defaultPorts[PortEnvVar.Backend];

/** Set when a release's launcher started this server, to the origin the launcher serves. */
const launcherOrigin = process.env[launcherOriginEnvVar] || undefined;

/**
 * Behind the launcher, the browser's TLS ends at the launcher, which owns the public port. Before
 * anything else starts, so a computer without a certificate gets only the HTTPS setup.
 */
const tlsOptions = await readTlsOptionsOrServeSetup({
    port,
    launcherOrigin,
});

type SocketAttachment = {
    attachment: PaneAttachment;
    folder: string;
    kind: PaneKind;
    user: PublicUser | undefined;
};

const attachmentsByWebSocket = new WeakMap<object, SocketAttachment>();

/** Every open WebSocket, with the account that opened it. */
const userSockets = new Map<
    {
        terminate(): void;
    },
    PublicUser['id']
>();

/**
 * Drops every WebSocket the account has open, once its logins stop being valid, so none keeps the
 * access its login gave. A dropped terminal socket only detaches from its process.
 */
function closeUserSockets(userId: PublicUser['id']) {
    userSockets.forEach((socketUserId, socket) => {
        if (socketUserId === userId) {
            socket.terminate();
        }
    });
}

await migrateLegacyConfigFiles();

await migrateReviewFolders({
    /**
     * Stays in the app rather than the review plugin: it renames the keys of the pane sessions and
     * folder activity files, so it has to finish before those load below.
     */
    reviewsDir: manualReviewSkillDir,
    legacyReviewsDir,
    folderKeyedFiles: [
        {
            legacyPath: legacySessionStorePath,
            path: sessionStorePath,
        },
        {
            legacyPath: legacyFolderActivityPath,
            path: folderActivityPath,
        },
    ],
});
/** Before anything saves the app state, which drops the repo activity this migrates. */
await loadFolderActivity();
await migratePluginIds();
await updateAppState(migrateOnboardingState);
void pruneFolderStates();

await ensureDaemon();
await killLegacyPanes().catch((error: unknown) => {
    log.warning(
        `Stopping the AI tabs an earlier release left running failed, so they run until the PTY daemon restarts: ${extractErrorMessage(error)}`,
    );
});

await startFolderInfoRefreshLoop();

startConfigBackupLoop();

await initAuth();

/** Before the plugins start, so their adoption runs as soon as they listen for the admin. */
const startupAdmin = await (await getUserStore()).findOldestActiveAdmin();
if (startupAdmin) {
    await adoptOwnerlessRecords(startupAdmin.id);
}

await startPluginServers(({message, audience}) => {
    pluginEventSockets.forEach((user, socket) => {
        if (
            canUsePlugin(message.pluginId, getMemberAccess(user)) &&
            isInAudience({
                audience,
                user,
            })
        ) {
            socket.send(message);
        }
    });
});

setInterval(() => {
    pluginEventSockets.forEach((user, socket) => {
        socket.send({
            pluginId: '',
            event: pluginEventsHeartbeatEvent,
            data: {},
        });
    });
}, pluginEventsHeartbeatInterval.milliseconds);

type HostContext = {
    /** Undefined only on public routes, for a request with no login. */
    user: PublicUser | undefined;
    accountSettingsRevision: number;
};

/** For routes that aren't public, where {@link isRouteAllowed} has already rejected a missing login. */
function requireUser(context: Readonly<HostContext>) {
    return assertWrap.isDefined(context.user);
}

const implementor = createApiImplementor<HostContext>()(agentStormService);

/** Blocks one address from guessing one username's password past a few tries at a time. */
const loginThrottle = createLoginThrottle({
    maxAttempts: 10,
    window: {
        minutes: 15,
    },
});

/** Blocks one address from trying many usernames, which {@link loginThrottle} alone allows. */
const loginAddressThrottle = createLoginThrottle({
    maxAttempts: 50,
    window: {
        minutes: 15,
    },
});

/** Blocks one address from guessing the setup code past a few tries at a time. */
const setupThrottle = createLoginThrottle({
    maxAttempts: 10,
    window: {
        minutes: 15,
    },
});

function readRequestAddress(request: Readonly<ServerRequest>) {
    return readClientAddress({
        headers: request.headers,
        remoteAddress: request.socket.remoteAddress,
        isBehindLauncher: !!launcherOrigin,
    });
}

function createErrorMessageResponse(errorMessage: string) {
    return {
        [HttpStatus.Ok]: {
            responseData: {
                errorMessage,
            },
        },
    } as const;
}

/** Answers a {@link UserInputError} with its message, which the form shows. */
async function answerUserInputErrors<Result>(callback: () => Promise<Result>) {
    try {
        return await callback();
    } catch (error) {
        if (error instanceof UserInputError) {
            return createErrorMessageResponse(error.message);
        }
        throw error;
    }
}

const authStatusImplementation = implementor.implementEndpoint(authStatusEndpoint, {
    async [HttpMethod.Get]({context}) {
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    hasUsers: await (await getUserStore()).hasActiveUsers(),
                    user: context.user,
                },
            },
        };
    },
});

const authSetupImplementation = implementor.implementEndpoint(authSetupEndpoint, {
    async [HttpMethod.Post]({requestData, requestHeaders, request}) {
        const throttleKey = readRequestAddress(request);
        if (!setupThrottle.reserveAttempt(throttleKey)) {
            return createErrorMessageResponse(
                'Too many wrong setup codes from this device. Try again later.',
            );
        } else if (!(await verifySetupCode(requestData.setupCode))) {
            return createErrorMessageResponse('That setup code is wrong.');
        }
        setupThrottle.clearAttempts(throttleKey);
        return await answerUserInputErrors(async () => {
            const user = await (await getUserStore()).createFirstAdmin(requestData);
            await removeSetupCode();
            await adoptOwnerlessRecords(user.id).catch((error: unknown) => {
                log.warning(
                    `Giving the new admin the records from before accounts existed failed, so the next start retries it: ${extractErrorMessage(error)}`,
                );
            });
            return {
                [HttpStatus.Ok]: {
                    responseData: {
                        user,
                    },
                    headers: {
                        'set-cookie': await createLoginCookies({
                            userId: user.id,
                            requestHeaders,
                        }),
                    },
                },
            };
        });
    },
});

const authLoginImplementation = implementor.implementEndpoint(authLoginEndpoint, {
    async [HttpMethod.Post]({requestData, requestHeaders, request}) {
        const address = readRequestAddress(request);
        const throttleKey = `${address}|${normalizeUsername(requestData.username)}`;
        if (
            !loginAddressThrottle.reserveAttempt(address) ||
            !loginThrottle.reserveAttempt(throttleKey)
        ) {
            return createErrorMessageResponse(
                'Too many login attempts from this device. Try again later.',
            );
        }
        const user = await (await getUserStore()).verifyLogin(requestData);
        if (!user) {
            return createErrorMessageResponse('Wrong username or password.');
        }
        loginThrottle.clearAttempts(throttleKey);
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    user,
                },
                headers: {
                    'set-cookie': await createLoginCookies({
                        userId: user.id,
                        requestHeaders,
                    }),
                },
            },
        };
    },
});

const authLogoutImplementation = implementor.implementEndpoint(authLogoutEndpoint, {
    async [HttpMethod.Post]({requestHeaders, context}) {
        if (context.user) {
            await (await getUserStore()).resetSessions(context.user.id);
            closeUserSockets(context.user.id);
        }
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
                headers: {
                    'set-cookie': await createLogoutCookies(requestHeaders),
                },
            },
        };
    },
});

const changePasswordImplementation = implementor.implementEndpoint(changePasswordEndpoint, {
    async [HttpMethod.Post]({requestData, requestHeaders, context}) {
        return await answerUserInputErrors(async () => {
            const userId = requireUser(context).id;
            await (
                await getUserStore()
            ).changeOwnPassword({
                ...requestData,
                userId,
            });
            closeUserSockets(userId);
            return {
                [HttpStatus.Ok]: {
                    responseData: {
                        ok: true,
                    },
                    /** The change logs out every login, so this one gets a new one. */
                    headers: {
                        'set-cookie': await createLoginCookies({
                            userId,
                            requestHeaders,
                        }),
                    },
                },
            };
        });
    },
});

const usersImplementation = implementor.implementEndpoint(usersEndpoint, {
    async [HttpMethod.Get]() {
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    users: await (await getUserStore()).listActiveUsers(),
                },
            },
        };
    },
});

const createUserImplementation = implementor.implementEndpoint(createUserEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        return await answerUserInputErrors(async () => {
            return {
                [HttpStatus.Ok]: {
                    responseData: {
                        user: await (
                            await getUserStore()
                        ).createUser({
                            ...requestData,
                            settingsSourceUserId: requireUser(context).id,
                        }),
                    },
                },
            };
        });
    },
});

const updateUserImplementation = implementor.implementEndpoint(updateUserEndpoint, {
    async [HttpMethod.Patch]({requestData}) {
        return await answerUserInputErrors(async () => {
            const user = await (await getUserStore()).setFolderAccess(requestData);
            closeUserSockets(user.id);
            return {
                [HttpStatus.Ok]: {
                    responseData: {
                        user,
                    },
                },
            };
        });
    },
    async [HttpMethod.Post]({requestData}) {
        return await answerUserInputErrors(async () => {
            const user = await (await getUserStore()).updateUser(requestData);
            /** Open sockets keep the role they opened with, so they reconnect with the new one. */
            closeUserSockets(user.id);
            return {
                [HttpStatus.Ok]: {
                    responseData: {
                        user,
                    },
                },
            };
        });
    },
});

const resetUserPasswordImplementation = implementor.implementEndpoint(resetUserPasswordEndpoint, {
    async [HttpMethod.Post]({requestData, requestHeaders, context}) {
        return await answerUserInputErrors(async () => {
            await (await getUserStore()).setPassword(requestData);
            closeUserSockets(requestData.userId);
            return {
                [HttpStatus.Ok]: {
                    responseData: {
                        ok: true,
                    },
                    /** Resetting your own password would otherwise log you out too. */
                    headers:
                        requestData.userId === context.user?.id
                            ? {
                                  'set-cookie': await createLoginCookies({
                                      userId: requestData.userId,
                                      requestHeaders,
                                  }),
                              }
                            : undefined,
                },
            };
        });
    },
});

const deleteUserImplementation = implementor.implementEndpoint(deleteUserEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        return await answerUserInputErrors(async () => {
            await (await getUserStore()).deactivateUser(requestData.userId);
            closeUserSockets(requestData.userId);
            return {
                [HttpStatus.Ok]: {
                    responseData: {
                        ok: true,
                    },
                },
            };
        });
    },
});

function visibleSettings(settings: Readonly<Settings>, user: Readonly<PublicUser>) {
    const access = getMemberAccess(user);
    if (!access) {
        return settings;
    }
    function isShared(folder: string) {
        return canAccessFolder({
            access,
            repoPath: findFolderRepoPath(folder) || folder,
        });
    }
    function isSharedEntry({folder}: Readonly<{folder: string}>) {
        return isShared(folder);
    }
    return {
        ...settings,
        folderPostWorktreeCmds: settings.folderPostWorktreeCmds.filter(isSharedEntry),
        folderReviewSkills: settings.folderReviewSkills.filter(isSharedEntry),
        folderNotifications: settings.folderNotifications?.filter(isSharedEntry),
        sidebarFolderOrder: settings.sidebarFolderOrder?.filter(isShared),
        sidebarFolderGroups: settings.sidebarFolderGroups
            ?.map((group) => {
                return {
                    ...group,
                    folders: group.folders.filter(isShared),
                };
            })
            .filter((group) => group.folders.length),
    };
}

const settingsImplementation = implementor.implementEndpoint(settingsEndpoint, {
    async [HttpMethod.Get]({context}) {
        const user = requireUser(context);
        return {
            [HttpStatus.Ok]: {
                responseData: visibleSettings(await loadUserSettings(user.id), user),
            },
        };
    },
    async [HttpMethod.Put]({requestData, context}) {
        const userId = requireUser(context).id;
        await saveUserSettings({
            userId,
            settings: requestData,
        });
        const settings = await loadUserSettings(userId);
        await finishEditedNotificationsStep(settings);
        void refreshFolderMetadata();
        return {
            [HttpStatus.Ok]: {
                responseData: settings,
            },
        };
    },
    async [HttpMethod.Patch]({requestData, context}) {
        const settings = await patchUserSettings({
            userId: requireUser(context).id,
            patch: requestData,
        });
        void refreshFolderMetadata();
        return {
            [HttpStatus.Ok]: {
                responseData: visibleSettings(settings, requireUser(context)),
            },
        };
    },
});

const folderSettingsImplementation = implementor.implementEndpoint(folderSettingsEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        const folder = normalizePath(requestData.folder);
        const [
            files,
            {folders: trustedFolders, refusedFolders},
        ] = await Promise.all([
            readFolderSettingsFiles({
                folder,
            }),
            readFolderTrustLists(),
        ]);
        const trustedFolder = await findFolderTrust({
            folder,
            trustedFolders,
        });
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    files: files.map((file) => {
                        return {
                            path: file.path,
                            contents: file.text,
                            contentHash: file.contentHash,
                            approval: file.approval,
                            problem: file.problem,
                        };
                    }),
                    trustedFolder,
                    refusedFolder: findFolderRefusal({
                        folder,
                        trustedFolder,
                        refusedFolders,
                    }),
                    reviewPullRequest: parseReviewFolder(folder),
                },
            },
        };
    },
});

const folderSettingsApprovalImplementation = implementor.implementEndpoint(
    folderSettingsApprovalEndpoint,
    {
        async [HttpMethod.Put]({requestData}) {
            await saveFolderSettingsApproval(requestData);
            return {
                [HttpStatus.Ok]: {
                    responseData: {
                        ok: true,
                    },
                },
            };
        },
    },
);

const saveDecision: Readonly<Record<FolderTrustDecision, (folder: string) => Promise<void>>> = {
    async [FolderTrustDecision.Trust](folder) {
        await saveFolderTrust({
            folder,
            isTrusted: true,
        });
    },
    [FolderTrustDecision.Refuse]: refuseFolderTrust,
    async [FolderTrustDecision.Forget](folder) {
        await saveFolderTrust({
            folder,
            isTrusted: false,
        });
    },
};

const folderTrustImplementation = implementor.implementEndpoint(folderTrustEndpoint, {
    async [HttpMethod.Put]({requestData}) {
        await saveDecision[requestData.decision](requestData.folder);
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const folderSettingsOpenImplementation = implementor.implementEndpoint(folderSettingsOpenEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        await openFolderSettingsFile(requestData.path);
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const pluginsImplementation = implementor.implementEndpoint(pluginsEndpoint, {
    async [HttpMethod.Get]() {
        return {
            [HttpStatus.Ok]: {
                responseData: await readPlugins(),
            },
        };
    },
});

const pluginDecisionImplementation = implementor.implementEndpoint(pluginDecisionEndpoint, {
    async [HttpMethod.Put]({requestData}) {
        return {
            [HttpStatus.Ok]: {
                responseData: await savePluginDecision(requestData),
            },
        };
    },
});

const pluginCodeImplementation = implementor.implementEndpoint(pluginCodeEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        return {
            [HttpStatus.Ok]: {
                responseData: await readActivePluginCode(requestData.pluginId),
            },
        };
    },
});

const pluginCallImplementation = implementor.implementEndpoint(pluginCallEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        const startedAt = Date.now();
        try {
            return {
                [HttpStatus.Ok]: {
                    responseData: {
                        response: await callPluginServer({
                            ...requestData,
                            user: context.user,
                        }),
                    },
                },
            };
        } catch (error) {
            return {
                [HttpStatus.Ok]: {
                    responseData: {
                        errorMessage: extractErrorMessage(error),
                    },
                },
            };
        } finally {
            /** The plugin's response doesn't wait on debug logging, and its failures are ignored. */
            void logPluginCallDebug({
                pluginId: requestData.pluginId,
                call: requestData.call,
                startedAt,
            });
        }
    },
});

type PluginEventMessage = WebSocketHostMessageType<typeof pluginEventsWebSocket>;

/** Every open plugin events socket, which each plugin event goes to, with its user. */
const pluginEventSockets = new Map<
    {
        send(message: PluginEventMessage): void;
    },
    Readonly<PublicUser>
>();

const pluginEventsImplementation = implementor.implementWebSocket(pluginEventsWebSocket, {
    open({webSocket, context}) {
        const user = requireUser(context);
        pluginEventSockets.set(webSocket, user);
        userSockets.set(webSocket, user.id);
    },
    close({webSocket}) {
        pluginEventSockets.delete(webSocket);
        userSockets.delete(webSocket);
    },
});

const notificationsImplementation = implementor.implementWebSocket(notificationsWebSocket, {
    async open({webSocket, context}) {
        const user = requireUser(context);
        userSockets.set(webSocket, user.id);
        await setNotificationSocket({
            socket: webSocket,
            user,
            windowState: {
                isActive: false,
                deviceId: '',
                paths: [],
            },
        });
        await sendSavedNotifications({
            socket: webSocket,
            user,
        });
    },
    async message({webSocket, message, context}) {
        if ('dismissedIds' in message) {
            await sendDismissedNotifications(message.dismissedIds);
        } else {
            await setNotificationSocket({
                socket: webSocket,
                user: requireUser(context),
                windowState: message,
            });
        }
    },
    close({webSocket}) {
        removeNotificationSocket(webSocket);
        userSockets.delete(webSocket);
    },
});

const pushKeyImplementation = implementor.implementEndpoint(pushKeyEndpoint, {
    async [HttpMethod.Get]() {
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    publicKey: (await readVapidKeys()).publicKey,
                },
            },
        };
    },
});

const pushSubscribeImplementation = implementor.implementEndpoint(pushSubscribeEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        await addPushSubscription({
            ...requestData,
            ownerUserId: requireUser(context).id,
        });
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const pushUnsubscribeImplementation = implementor.implementEndpoint(pushUnsubscribeEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        await removePushSubscriptions(({endpoint}) => endpoint === requestData.endpoint);
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const pushTestImplementation = implementor.implementEndpoint(pushTestEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    errorMessage: await sendTestPush(requestData.endpoint),
                },
            },
        };
    },
});

const addRepoImplementation = implementor.implementEndpoint(addRepoEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        const {isNew} = await addRepo(requestData.path, requireUser(context));
        /**
         * Re-enumerate folder targets now so the new repo shows up in `/folders` immediately
         * instead of waiting for the next background sweep (git/PR fields fill in over the next
         * sweep).
         */
        await refreshFolderInfoNow();
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    repos: addRepoActivity({
                        repos: (await loadAppStateSnapshot()).repos,
                        user: context.user,
                    }),
                    isNew,
                },
            },
        };
    },
});

const uiLayoutImplementation = implementor.implementEndpoint(uiLayoutEndpoint, {
    async [HttpMethod.Get]({context}) {
        const user = requireUser(context);
        const layout = await loadUiLayout(user.id);
        const access = getMemberAccess(user);
        function visibleTabs<Value>(tabs: Readonly<Record<string, Value>>) {
            return typedObjectFromEntries(
                getObjectTypedEntries(tabs).filter(([key]) => {
                    const {folder} = parsePaneGroupKey(key);
                    return (
                        !folder ||
                        canAccessFolder({
                            access,
                            repoPath: findFolderRepoPath(folder) || folder,
                        })
                    );
                }),
            );
        }
        return {
            [HttpStatus.Ok]: {
                responseData: access
                    ? {
                          ...layout,
                          tabLayouts: visibleTabs(layout.tabLayouts),
                          tabSelections: visibleTabs(layout.tabSelections),
                      }
                    : layout,
            },
        };
    },
});

const tabLayoutSaveImplementation = implementor.implementEndpoint(tabLayoutSaveEndpoint, {
    async [HttpMethod.Put]({requestData, context}) {
        return {
            [HttpStatus.Ok]: {
                responseData: await saveTabLayout({
                    ...requestData,
                    userId: requireUser(context).id,
                }),
            },
        };
    },
});

const activityBarSaveImplementation = implementor.implementEndpoint(activityBarSaveEndpoint, {
    async [HttpMethod.Put]({requestData, context}) {
        return {
            [HttpStatus.Ok]: {
                responseData: await saveActivityBar({
                    ...requestData,
                    userId: requireUser(context).id,
                }),
            },
        };
    },
});

const rememberedSelectionSaveImplementation = implementor.implementEndpoint(
    rememberedSelectionSaveEndpoint,
    {
        async [HttpMethod.Put]({requestData, context}) {
            return {
                [HttpStatus.Ok]: {
                    responseData: await saveRememberedSelection({
                        ...requestData,
                        userId: requireUser(context).id,
                    }),
                },
            };
        },
    },
);

const hiddenPullRequestSaveImplementation = implementor.implementEndpoint(
    hiddenPullRequestSaveEndpoint,
    {
        async [HttpMethod.Put]({requestData, context}) {
            return {
                [HttpStatus.Ok]: {
                    responseData: await saveHiddenPullRequest({
                        ...requestData,
                        userId: requireUser(context).id,
                    }),
                },
            };
        },
    },
);

const foldersImplementation = implementor.implementEndpoint(foldersEndpoint, {
    async [HttpMethod.Get]({context}) {
        const foldersRead = runAsUser(context.user, getCachedFolders);
        const trustListsRead = foldersRead.then((folders) => {
            return folders.length
                ? readFolderTrustLists()
                : {
                      folders: [],
                      refusedFolders: [],
                  };
        });

        async function readFolderTrust() {
            const [
                folders,
                {folders: trustedFolders, refusedFolders},
            ] = await Promise.all([
                foldersRead,
                trustListsRead,
            ]);
            const reviewFolders: {folder: string; index: number}[] = [];
            const trustedFoldersByIndex = folders.map(({path: folder}, index) => {
                if (!isReviewFolder(folder)) {
                    return findTrustingFolder({
                        folder,
                        trustedFolders,
                    });
                }
                reviewFolders.push({
                    folder,
                    index,
                });
                return undefined;
            });
            if (reviewFolders.length) {
                let reviewFileRead: ReturnType<typeof readManualReviewFileSnapshot> | undefined;
                let reviewSourcesRead: ReturnType<typeof readTrustedReviewSources> | undefined;
                function readReviewFile() {
                    reviewFileRead ||= readManualReviewFileSnapshot(manualReviewStatePath);
                    return reviewFileRead;
                }
                function readReviewSources() {
                    reviewSourcesRead ||= readTrustedReviewSources();
                    return reviewSourcesRead;
                }
                await Promise.all(
                    reviewFolders.map(async ({folder, index}) => {
                        trustedFoldersByIndex[index] = await findFolderTrust({
                            folder,
                            trustedFolders,
                            readReviewFile,
                            readReviewSources,
                        });
                    }),
                );
            }
            return {
                refusedFolders,
                trustedFoldersByIndex,
            };
        }

        const [
            {folders, unapprovedSettingsByIndex},
            settingsRevision,
            {repos},
            pluginsRevision,
            frontendBuildId,
            {trustedFoldersByIndex, refusedFolders},
        ] = await Promise.all([
            foldersRead.then((folders) => {
                return readFoldersWithSettingsApproval(folders, () => trustListsRead);
            }),
            readSettingsRevision(),
            loadAppStateSnapshot(),
            readPluginsRevision(),
            readFrontendBuildId(),
            readFolderTrust(),
        ]);
        const readWatchMode = createPluginWatchModeReader();
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    user: requireUser(context),
                    folders: folders.map((folder, index) => {
                        const trustedFolder = trustedFoldersByIndex[index];
                        return {
                            ...folder,
                            watchMode: readWatchMode?.(folder.path) || folder.watchMode,
                            hasUnapprovedSettings: unapprovedSettingsByIndex[index],
                            trustedFolder,
                            refusedFolder: refusedFolders.length
                                ? findFolderRefusal({
                                      folder: folder.path,
                                      trustedFolder,
                                      refusedFolders,
                                  })
                                : undefined,
                        };
                    }),
                    settingsRevision,
                    accountSettingsRevision: context.accountSettingsRevision,
                    repos: addRepoActivity({
                        repos,
                        user: context.user,
                    }),
                    uiLayoutRevision: readUiLayoutRevision(),
                    pluginsRevision,
                    startingPlugins: readPluginStartupStatuses(),
                    frontendBuildId,
                    fileManagerName: currentFileManagerName,
                },
            },
        };
    },
});

const updateCheckImplementation = implementor.implementEndpoint(updateCheckEndpoint, {
    async [HttpMethod.Get]() {
        return {
            [HttpStatus.Ok]: {
                responseData: await getUpdateStatus(),
            },
        };
    },
});

const installUpdateImplementation = implementor.implementEndpoint(installUpdateEndpoint, {
    async [HttpMethod.Post]() {
        await startUpdateInstall();
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const switchUpdateImplementation = implementor.implementEndpoint(switchUpdateEndpoint, {
    async [HttpMethod.Post]() {
        await switchToPreparedUpdate();
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const onboardingImplementation = implementor.implementEndpoint(onboardingEndpoint, {
    async [HttpMethod.Get]() {
        return {
            [HttpStatus.Ok]: {
                responseData: await refreshOnboardingStatus(),
            },
        };
    },
    async [HttpMethod.Post]({requestData}) {
        await finishOnboardingSteps(requestData.steps);
        pluginEventSockets.forEach((user, socket) => {
            socket.send({
                pluginId: coreEventsApi.pluginId,
                event: 'onboardingFinished' satisfies keyof typeof coreEventsApi.events,
                data: {
                    steps: requestData.steps,
                } satisfies typeof coreEventsApi.events.onboardingFinished.runtimeType,
            });
        });
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const githubLoginImplementation = implementor.implementEndpoint(githubLoginEndpoint, {
    [HttpMethod.Get]() {
        return {
            [HttpStatus.Ok]: {
                responseData: readGitHubLogin(),
            },
        };
    },
    async [HttpMethod.Post]() {
        return {
            [HttpStatus.Ok]: {
                responseData: await startGitHubLogin(),
            },
        };
    },
});

const startAtLoginImplementation = implementor.implementEndpoint(startAtLoginEndpoint, {
    async [HttpMethod.Get]() {
        return {
            [HttpStatus.Ok]: {
                responseData: await readStartAtLoginStatus(),
            },
        };
    },
    async [HttpMethod.Post]({requestData}) {
        return {
            [HttpStatus.Ok]: {
                responseData: await setStartAtLogin(requestData.isEnabled),
            },
        };
    },
});

/**
 * Reads the folder's tab list, merged with whatever sessions the daemon actually holds a PTY for,
 * so a running session can never lack a tab. Also materializes the implicit first session for
 * folders that predate multi-session.
 */
const sessionListImplementation = implementor.implementEndpoint(sessionListEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        const folder = normalizePath(requestData.folder);
        if (
            !canAccessPane({
                access: getMemberAccess(context.user),
                paneId: PaneKind.Shell,
            })
        ) {
            return {
                [HttpStatus.Ok]: {
                    responseData: {
                        [PaneKind.Shell]: [],
                    },
                },
            };
        }
        return {
            [HttpStatus.Ok]: {
                responseData: await runAsUser(context.user, async () => {
                    return await reconcileFolderSessions({
                        folder,
                        readLiveSessionIds() {
                            return getLiveFolderSessionIds(folder);
                        },
                    });
                }),
            },
        };
    },
});

const sessionCreateImplementation = implementor.implementEndpoint(sessionCreateEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        return {
            [HttpStatus.Ok]: {
                responseData: await runAsUser(context.user, async () => {
                    return await createFolderSession({
                        folder: normalizePath(requestData.folder),
                        kind: requestData.kind,
                        scope: requestData.scope,
                    });
                }),
            },
        };
    },
});

const sessionRenameImplementation = implementor.implementEndpoint(sessionRenameEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        return {
            [HttpStatus.Ok]: {
                responseData: await runAsUser(context.user, async () => {
                    return await renameFolderSession({
                        folder: normalizePath(requestData.folder),
                        kind: requestData.kind,
                        sessionId: requestData.sessionId,
                        name: requestData.name,
                    });
                }),
            },
        };
    },
});

const sessionCloseImplementation = implementor.implementEndpoint(sessionCloseEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        return {
            [HttpStatus.Ok]: {
                responseData: await runAsUser(context.user, async () => {
                    return await closeFolderSession({
                        ...requestData,
                        folder: normalizePath(requestData.folder),
                    });
                }),
            },
        };
    },
});

const sessionScopeMoveImplementation = implementor.implementEndpoint(sessionScopeMoveEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        return {
            [HttpStatus.Ok]: {
                responseData: await runAsUser(context.user, async () => {
                    return await moveFolderSessionScope(requestData);
                }),
            },
        };
    },
});

async function closeFolderSession({
    folder,
    kind,
    sessionId,
}: Readonly<{
    folder: string;
    kind: PaneKind;
    sessionId: string;
}>) {
    if (
        !(await hasFolderSession({
            folder,
            kind,
            sessionId,
        }))
    ) {
        return await getFolderSessions(folder);
    }
    /**
     * Kill the PTY and drop the cached daemon snapshot before removing the tab. The other order
     * leaves a window where the tab is gone but a snapshot still lists its PTY as live, and any
     * session-list request in that window has `reconcileFolderSessions` re-add it as an unnamed
     * tab.
     */
    await killPaneSession({
        folder,
        kind,
        sessionId,
    }).catch(() => {
        /* no live PTY for this session (never attached, or daemon restarted) */
    });
    invalidatePaneStatuses();
    return (
        await removeFolderSession({
            folder,
            kind,
            sessionId,
        })
    ).sessions;
}

const restartPaneImplementation = implementor.implementEndpoint(restartPaneEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        const folder = normalizePath(requestData.folder);
        await runAsUser(context.user, async () => {
            await restartPane({
                folder,
                kind: requestData.kind,
                sessionId: await resolveSessionId({
                    folder,
                    kind: requestData.kind,
                    sessionId: requestData.sessionId || undefined,
                    requireRequestedSession: true,
                }),
            });
        });
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const paneInputImplementation = implementor.implementEndpoint(paneInputEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        try {
            await runAsUser(context.user, async () => {
                await sendPaneText({
                    ...requestData,
                    sessionId:
                        requestData.sessionId ||
                        (await findOrCreateFirstSession({
                            folder: requestData.folder,
                            kind: requestData.kind,
                        })),
                });
            });
        } catch (error) {
            await appendFile(
                failedPaneInputsPath,
                `${JSON.stringify({
                    at: toUtcIsoString(getNowInUtcTimezone()),
                    error: extractErrorMessage(error),
                    ...requestData,
                })}\n`,
            ).catch(() => {
                /* ignore append errors */
            });
            throw error;
        }
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const clientErrorImplementation = implementor.implementEndpoint(clientErrorEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        /**
         * One JSON object per line so the file can be tailed and grepped. Append failures are
         * swallowed: a crash reporter that itself errors would turn one frontend bug into two.
         */
        await appendFile(
            clientErrorLogPath,
            `${JSON.stringify({
                at: toUtcIsoString(getNowInUtcTimezone()),
                ...requestData,
            })}\n`,
        ).catch(() => {
            /* ignore append errors */
        });
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const clientFreezeImplementation = implementor.implementEndpoint(clientFreezeEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        await appendPerfLog({
            side: 'client',
            event: 'freeze',
            ...requestData,
        });
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const clientDebugLogImplementation = implementor.implementEndpoint(clientDebugLogEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        await appendDebugLog(requestData);
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const clientPerfImplementation = implementor.implementEndpoint(clientPerfEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        await appendPerfLog({
            side: 'client',
            event: 'window',
            ...requestData,
        });
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const userInputImplementation = implementor.implementEndpoint(userInputEndpoint, {
    async [HttpMethod.Post]() {
        await recordUserInput();
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const restartDaemonImplementation = implementor.implementEndpoint(restartDaemonEndpoint, {
    async [HttpMethod.Post]() {
        await shutdownDaemon().catch(() => {
            /* daemon may already be down; ensureDaemon below will respawn */
        });
        await waitForDaemonGone({
            seconds: 3,
        });
        await ensureDaemon();
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

/**
 * The saved repo that owns `folder`: the folder's parent repo when it's a worktree, else the folder
 * itself. Undefined for unknown folders (stale paths, freshly deleted worktrees, a race against the
 * folder-info refresh) and an unreadable state, since callers only record best-effort metadata.
 */
async function findOwningRepo(folder: string) {
    const repoPath = findParentRepoPath(folder) || normalizePath(folder);
    return (await hasSavedRepoPath(repoPath).catch(() => false)) ? repoPath : undefined;
}

const touchRepoImplementation = implementor.implementEndpoint(touchRepoEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        const repoPath = await findOwningRepo(requestData.folder);
        if (repoPath) {
            touchRepo(repoPath, requireUser(context));
        }
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const hideRepoImplementation = implementor.implementEndpoint(hideRepoEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        const repoPath = await findOwningRepo(requestData.folder);
        if (repoPath) {
            const user = requireUser(context);
            await runAsUser(user, archiveRepoThreads, repoPath);
            recordActivity({
                kind: ActivityKind.Hidden,
                path: repoPath,
                user,
            });
        }
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const unhideRepoImplementation = implementor.implementEndpoint(unhideRepoEndpoint, {
    async [HttpMethod.Post]({requestData, context}) {
        const repoPath = await findOwningRepo(requestData.folder);
        if (repoPath) {
            forgetActivity({
                kind: ActivityKind.Hidden,
                path: repoPath,
                user: context.user,
            });
        }
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const removeRepoImplementation = implementor.implementEndpoint(removeRepoEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        const folder = normalizePath(requestData.folder);
        await updateAppState((state) => {
            if (!state.repos.some((repo) => repo.path === folder)) {
                return undefined;
            }
            return {
                ...state,
                repos: state.repos.filter((repo) => repo.path !== folder),
            };
        });
        [
            ActivityKind.Repo,
            ActivityKind.Hidden,
        ].forEach((kind) => {
            forgetActivity({
                kind,
                path: folder,
                user: undefined,
            });
        });
        await refreshFolderInfoNow();
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const revealRepoImplementation = implementor.implementEndpoint(revealRepoEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        await revealInFileManager(normalizePath(requestData.folder));
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    ok: true,
                },
            },
        };
    },
});

const checkPathImplementation = implementor.implementEndpoint(checkPathEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        const resolvedPath = normalizePath(requestData.path);
        const exists = await stat(resolvedPath)
            .then(() => true)
            .catch(() => false);
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    resolvedPath,
                    exists,
                },
            },
        };
    },
});

const createPathImplementation = implementor.implementEndpoint(createPathEndpoint, {
    async [HttpMethod.Post]({requestData}) {
        /**
         * `recursive: true` mkdirs every missing parent and is a no-op if the directory already
         * exists — matches `mkdir -p` semantics, which is what the user expects from "type the path
         * to create".
         */
        const resolvedPath = normalizePath(requestData.path);
        await mkdir(resolvedPath, {
            recursive: true,
        });
        return {
            [HttpStatus.Ok]: {
                responseData: {
                    resolvedPath,
                },
            },
        };
    },
});

const ptyImplementation = implementor.implementWebSocket(ptyWebSocket, {
    async open({webSocket, searchParams, context}) {
        userSockets.set(webSocket, requireUser(context).id);
        await runAsUser(context.user, async () => {
            const folder = searchParams.folder;
            const kind = searchParams.kind;
            /**
             * Client-requested scrollback line cap (see `ptyWebSocket` search params). Empty or
             * invalid → undefined, which the daemon treats as "replay the full buffer".
             */
            const parsedScrollbackLimit = Number.parseInt(searchParams.scrollbackLimit, 10);
            const scrollbackLimit = Number.isFinite(parsedScrollbackLimit)
                ? parsedScrollbackLimit
                : undefined;
            /**
             * Resolve against the stored tab list so a hand-edited URL or a client whose session
             * list hasn't loaded attaches to a real session rather than spawning a PTY under an id
             * no tab points at.
             */
            const sessionId = await resolveSessionId({
                folder,
                kind,
                sessionId: searchParams.sessionId,
            });
            const attachment = await attachPane({
                folder,
                kind,
                sessionId,
                colors: {
                    foreground: searchParams.foreground,
                    background: searchParams.background,
                },
                scrollbackLimit,
                onData(data) {
                    webSocket.send(data);
                },
                async onExit(exitCode) {
                    if (exitCode == undefined) {
                        await webSocket.close();
                    }
                },
            });
            /**
             * A logout, or the browser leaving, can close the socket while the pane attaches, after
             * `close` already ran with no attachment to close.
             */
            if (webSocket.readyState !== webSocket.OPEN) {
                attachment.close();
                return;
            }
            attachmentsByWebSocket.set(webSocket, {
                attachment,
                folder,
                kind,
                user: context.user,
            });
        });
    },
    message({webSocket, message}) {
        const socketAttachment = attachmentsByWebSocket.get(webSocket);
        if (!socketAttachment) {
            return;
        } else if (typeof message === 'string') {
            /**
             * String frames are keystrokes (and pastes) from the user; binary frames are resizes,
             * which the browser sends on its own and so say nothing about the user being here.
             */
            recordActivity({
                kind: ActivityKind.Folder,
                path: socketAttachment.folder,
                user: socketAttachment.user,
            });
            socketAttachment.attachment.write(message);
            return;
        } else if ('colors' in message) {
            socketAttachment.attachment.setColors(message.colors);
            return;
        }
        socketAttachment.attachment.resize(message.resize);
    },
    close({webSocket}) {
        const socketAttachment = attachmentsByWebSocket.get(webSocket);
        socketAttachment?.attachment.close();
        attachmentsByWebSocket.delete(webSocket);
        userSockets.delete(webSocket);
    },
});

const implementation = implementApi<HostContext>()(agentStormService, {
    /**
     * Mute the framework's per-request info chatter (each request, websocket open/close, etc.) but
     * keep its default error logger — runtime failures still need to surface. Only `info` is
     * overridden; `error` falls back to the default.
     */
    serverLogger: {
        info: silentServerLogger.info,
    },
    async createHostContext({
        requestHeaders,
        endpointDefinition,
        webSocketDefinition,
        requestData,
        searchParams,
        request,
        response,
    }) {
        const access = findRouteAccess({
            path: (endpointDefinition || webSocketDefinition)?.path || '',
            method: request.method,
        });
        if (!access) {
            return {
                reject: {
                    statusCode: HttpStatus.NotFound,
                },
            };
        }
        const session = await readRequestUser({
            /** A browser can't set headers on a WebSocket, so the CSRF token comes as its protocol. */
            requestHeaders: webSocketDefinition
                ? {
                      ...requestHeaders,
                      [resolveCsrfHeaderName(authCsrfOption)]:
                          requestHeaders['sec-websocket-protocol'],
                  }
                : requestHeaders,
            allowRefresh: !webSocketDefinition && access !== EndpointAccess.Public,
        });
        if (session?.setCookie.length) {
            response.header('set-cookie', session.setCookie);
        }
        if (
            !isRouteAllowed({
                access,
                user: session?.user,
            }) ||
            !isRequestAllowed({
                access: getMemberAccess(session?.user),
                data: webSocketDefinition ? searchParams : requestData,
                findFolderRepoPath,
            })
        ) {
            return {
                reject: {
                    statusCode: session ? HttpStatus.Forbidden : HttpStatus.Unauthorized,
                    responseData: session ? 'Forbidden' : 'Unauthorized',
                },
            };
        }
        return {
            context: {
                user: session?.user,
                accountSettingsRevision: session?.accountSettingsRevision ?? 0,
            },
        };
    },
    endpoints: [
        authStatusImplementation,
        authSetupImplementation,
        authLoginImplementation,
        authLogoutImplementation,
        changePasswordImplementation,
        usersImplementation,
        createUserImplementation,
        updateUserImplementation,
        resetUserPasswordImplementation,
        deleteUserImplementation,
        settingsImplementation,
        folderSettingsImplementation,
        folderSettingsApprovalImplementation,
        folderTrustImplementation,
        folderSettingsOpenImplementation,
        pluginsImplementation,
        pluginDecisionImplementation,
        pluginCodeImplementation,
        pluginCallImplementation,
        addRepoImplementation,
        uiLayoutImplementation,
        tabLayoutSaveImplementation,
        activityBarSaveImplementation,
        rememberedSelectionSaveImplementation,
        hiddenPullRequestSaveImplementation,
        foldersImplementation,
        updateCheckImplementation,
        installUpdateImplementation,
        switchUpdateImplementation,
        onboardingImplementation,
        startAtLoginImplementation,
        githubLoginImplementation,
        restartPaneImplementation,
        paneInputImplementation,
        sessionListImplementation,
        sessionCreateImplementation,
        sessionRenameImplementation,
        sessionCloseImplementation,
        sessionScopeMoveImplementation,
        clientErrorImplementation,
        clientDebugLogImplementation,
        clientPerfImplementation,
        clientFreezeImplementation,
        restartDaemonImplementation,
        userInputImplementation,
        touchRepoImplementation,
        hideRepoImplementation,
        unhideRepoImplementation,
        removeRepoImplementation,
        revealRepoImplementation,
        checkPathImplementation,
        createPathImplementation,
        pushKeyImplementation,
        pushSubscribeImplementation,
        pushUnsubscribeImplementation,
        pushTestImplementation,
    ],
    webSockets: [
        ptyImplementation,
        pluginEventsImplementation,
        notificationsImplementation,
    ],
});

/**
 * Custom Fastify instance so we can raise `bodyLimit` past Fastify's 1 MB default. Image uploads
 * (screenshots dragged into a terminal) get base64-encoded inside a JSON body and that runs past
 * the default in a hurry.
 */
const serverOptions = {
    bodyLimit: convertByteSize(
        {
            megabytes: 25,
        },
        {
            bytes: true,
        },
    ).bytes,
};
/**
 * HTTP/2 over TLS because browsers cap HTTP/1.1 at six connections per origin: over a slow link (a
 * phone on Tailscale) the app's polls queue behind each other for seconds. `allowHTTP1` keeps
 * WebSockets working, since browsers open those over HTTP/1.1. The cast is because `@rest-vir/host`
 * only types the HTTP/1 server; it runs fine on fastify's HTTP/2 request and reply.
 */
const server = tlsOptions
    ? (fastify({
          ...serverOptions,
          http2: true,
          https: {
              ...tlsOptions,
              allowHTTP1: true,
          },
      }) satisfies FastifyInstance<any, any, any> as FastifyInstance)
    : fastify(serverOptions);
/** Behind the launcher, the browser still talks https: the launcher forwards its `Host` unchanged. */
guardRequests({
    server,
    isHttps: true,
});
startServerPerfLog(server);
startRequestDebugLog(server);
await attachApi(server, implementation, {
    externalOrigin: launcherOrigin || `https://localhost:${port}`,
});
await serveFrontend(server);
serveSandboxedFiles(server);
/**
 * Bind to `0.0.0.0` so the app is reachable over LAN, from a phone or another laptop. The login
 * check in `createHostContext` is what actually keeps a LAN attacker out — the bind alone is just a
 * reachability concern. Behind the launcher, only the launcher needs to reach this server.
 */
const listenAddress = await server.listen({
    port,
    host: launcherOrigin ? '127.0.0.1' : '0.0.0.0',
});

/** Resuming every tab can take a while, and the server is already usable without them. */
startLivePaneTracking().catch((error: unknown) => {
    log.warning(`Failed to restore tabs: ${extractErrorMessage(error)}`);
});
await logServerStartup();
startGhCallDebugLog();
await pruneDebugLogs();

log.success(`Agent Storm server listening on ${listenAddress}`);
