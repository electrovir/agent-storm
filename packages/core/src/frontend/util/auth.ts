import {
    agentStormService,
    authCsrfOption,
    authLoginEndpoint,
    authLogoutEndpoint,
    authSetupEndpoint,
    authStatusEndpoint,
    type PublicUser,
    UserRole,
} from '@agent-storm/common';
import {wait} from '@augment-vir/common';
import {HttpMethod, RestVirClient} from '@rest-vir/api';
import {getCurrentCsrfToken, resolveCsrfHeaderName} from 'auth-vir';
import {getBackendBaseUrl} from './service-origin.js';

/** The header every request outside the `/auth` routes sends its CSRF token in. */
export const csrfHeaderName = resolveCsrfHeaderName(authCsrfOption);

/** The CSRF token of the current login, read from its cookie. */
export function readCsrfToken() {
    return getCurrentCsrfToken();
}

export type LoginState = Readonly<{
    /** Undefined until the server has answered. */
    hasUsers: boolean | undefined;
    user: PublicUser | undefined;
}>;

const login: {
    state: LoginState;
    listeners: Set<(state: LoginState) => void>;
    pendingCheck: Promise<void> | undefined;
} = {
    state: {
        hasUsers: undefined,
        user: undefined,
    },
    listeners: new Set(),
    pendingCheck: undefined,
};

/**
 * Talks to the `/auth` routes, which answer without a login. It still sends the CSRF token when
 * there is one: without it the server ignores the login cookie, so the status check would never
 * find a login.
 */
const authClient = new RestVirClient(
    agentStormService,
    getBackendBaseUrl(),
    async (url, requestInit) => {
        const headers = new Headers(requestInit.headers);
        const csrfToken = readCsrfToken();
        if (csrfToken) {
            headers.set(csrfHeaderName, csrfToken);
        }
        return await fetch(url, {
            ...requestInit,
            headers,
        });
    },
);

function setLoginState(state: LoginState) {
    login.state = state;
    login.listeners.forEach((listener) => listener(state));
}

export function readLoginState() {
    return login.state;
}

export function isAdminLoggedIn() {
    return login.state.user?.role === UserRole.Admin;
}

export function subscribeLoginState(listener: (state: LoginState) => void) {
    login.listeners.add(listener);
    return () => {
        login.listeners.delete(listener);
    };
}

/** Asks the server who is logged in, retrying until it answers. */
async function checkLogin() {
    for (;;) {
        try {
            const result = await authClient.fetch(authStatusEndpoint)[HttpMethod.Get]();
            if (result.Ok) {
                setLoginState({
                    user: undefined,
                    ...result.Ok.responseData,
                });
                /**
                 * Another browser can create the first account, so a page showing the setup form
                 * keeps checking until it can show the login form instead.
                 */
                if (result.Ok.responseData.hasUsers) {
                    return;
                }
            }
        } catch {
            /** The server is down. The retry below waits for it. */
        }
        await wait({
            seconds: 2,
        });
    }
}

/**
 * Checks the login again, after a request was refused for having none. The login modal opens if
 * it's gone.
 */
export function recheckLogin() {
    login.pendingCheck ||= checkLogin().finally(() => {
        login.pendingCheck = undefined;
    });
    return login.pendingCheck;
}

function readOrWaitForCsrfToken() {
    const csrfToken = login.state.user ? readCsrfToken() : undefined;
    if (csrfToken) {
        return csrfToken;
    }
    /** Waits for the reload that follows logging in. */
    return new Promise<string>(() => {});
}

/** Returns the token directly when the current login is ready, or waits for a login check. */
export function readLoginCsrfToken() {
    return login.pendingCheck || !login.state.hasUsers
        ? recheckLogin().then(readOrWaitForCsrfToken)
        : readOrWaitForCsrfToken();
}

/**
 * Resolves with the login's CSRF token once someone is logged in. A page only ever serves one
 * login: logging in or out reloads it, so nothing opened for one account stays open for the next.
 */
export async function ensureLoggedIn() {
    return readLoginCsrfToken();
}

/** Reloads the page with the new login, or answers with the error message the server gave. */
function finishLogin(
    responseData: Readonly<{user: PublicUser}> | Readonly<{errorMessage: string}> | undefined,
) {
    if (!responseData) {
        return 'Agent Storm could not be reached.';
    } else if ('errorMessage' in responseData) {
        return responseData.errorMessage;
    }
    globalThis.location.reload();
    return undefined;
}

/** Logs in, which reloads the page, or answers with why it failed. */
export async function logIn(
    requestData: Readonly<{
        username: string;
        password: string;
    }>,
) {
    const result = await authClient
        .fetch(authLoginEndpoint)
        [HttpMethod.Post]({
            requestData,
        })
        .catch(() => undefined);
    return finishLogin(result?.Ok?.responseData);
}

/**
 * Creates the first account, an admin, and logs it in, which reloads the page. Answers with why it
 * failed otherwise.
 */
export async function setUpFirstAdmin(
    requestData: Readonly<{
        setupCode: string;
        username: string;
        password: string;
    }>,
) {
    const result = await authClient
        .fetch(authSetupEndpoint)
        [HttpMethod.Post]({
            requestData,
        })
        .catch(() => undefined);
    return finishLogin(result?.Ok?.responseData);
}

/** Logs out and reloads the page, which then asks for a login. */
export async function logOut() {
    await authClient.fetch(authLogoutEndpoint)[HttpMethod.Post]();
    globalThis.location.reload();
}
