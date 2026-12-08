import {authCsrfOption, type PublicUser} from '@agent-storm/common';
import {check} from '@augment-vir/assert';
import {ensureArray, omitObjectKeys} from '@augment-vir/common';
import {readFileOrUndefined} from 'agent-storm-util';
import {
    AuthCookie,
    BackendAuthClient,
    extractUserIdFromRequestHeaders,
    generateNewJwtKeys,
    type RawJwtKeys,
} from 'auth-vir';
import {mkdir, writeFile} from 'node:fs/promises';
import {type IncomingHttpHeaders, type OutgoingHttpHeaders} from 'node:http';
import {checkValidShape, defineShape} from 'object-shape-tester';
import {jwtKeysPath, serverStateDir} from './file-paths.js';
import {getUserStore} from './users-database.js';

const rawJwtKeysShape = defineShape({
    encryptionKey: '',
    signingKey: '',
});

const jwtKeysState: {
    keys: Promise<RawJwtKeys> | undefined;
} = {
    keys: undefined,
};

async function loadOrCreateJwtKeys(): Promise<RawJwtKeys> {
    const stored: unknown = JSON.parse((await readFileOrUndefined(jwtKeysPath)) || 'null');
    if (checkValidShape(stored, rawJwtKeysShape)) {
        return stored;
    }
    const keys = await generateNewJwtKeys();
    await mkdir(serverStateDir, {
        recursive: true,
    });
    await writeFile(jwtKeysPath, JSON.stringify(keys), {
        mode: 0o600,
    });
    return keys;
}

/** Typed up front because `getUserFromDatabase` reads its JWT params. */
const authClient: BackendAuthClient<PublicUser, PublicUser['id']> = new BackendAuthClient({
    csrf: authCsrfOption,
    /** Only names the cookies' `Domain`, which {@link toHostOnlyCookies} removes. */
    serviceOrigin: 'http://localhost',
    /** Allows the cookies over plain HTTP, which the app serves on a LAN without TLS. */
    isDev: true,
    getJwtKeys() {
        jwtKeysState.keys ??= loadOrCreateJwtKeys().catch((error: unknown) => {
            jwtKeysState.keys = undefined;
            throw error;
        });
        return jwtKeysState.keys;
    },
    async getUserFromDatabase({userId, requestHeaders}) {
        return await (
            await getUserStore()
        ).findSessionUser({
            userId,
            /**
             * Auth-vir doesn't pass along when the login started, so it's read from the cookie
             * again.
             */
            async readSessionStartedAt() {
                const login = await extractUserIdFromRequestHeaders({
                    headers: requestHeaders,
                    jwtParams: await authClient.getJwtParams(),
                    csrfHeaderNameOption: authCsrfOption,
                    cookieName: AuthCookie.Auth,
                });
                return login?.sessionStartedAt;
            },
        });
    },
    userSessionIdleTimeout: {
        days: 3,
    },
    sessionRefreshStartTime: {
        days: 1,
    },
    maxSessionDuration: {
        days: 30,
    },
});

/**
 * Removes each cookie's `Domain` attribute. auth-vir sets it to the service origin's host, but the
 * app is reached at whatever host the user typed (`localhost`, a LAN IP, a Tailscale name), and
 * browsers reject a `Domain` cookie on an IP address. A cookie without `Domain` belongs to the
 * exact host that set it.
 */
export function toHostOnlyCookies(headers: Readonly<OutgoingHttpHeaders> | undefined) {
    return ensureArray(headers?.['set-cookie'] ?? [])
        .filter(check.isString)
        .map((cookie) => cookie.replace(/;\s*Domain=[^;]*/i, ''));
}

/**
 * The user a request's login cookie and CSRF header belong to, and the cookies that extend their
 * session when `allowRefresh` is set.
 */
export async function readRequestUser({
    requestHeaders,
    allowRefresh,
}: Readonly<{
    requestHeaders: Readonly<IncomingHttpHeaders>;
    allowRefresh: boolean;
}>) {
    const result = await authClient.getSecureUser({
        requestHeaders,
        isSignUpCookie: false,
        allowUserAuthRefresh: allowRefresh,
    });
    return result
        ? {
              user: result.user,
              setCookie: toHostOnlyCookies(result.responseHeaders),
          }
        : undefined;
}

/** `set-cookie` values that log the user in. */
export async function createLoginCookies({
    userId,
    requestHeaders,
}: Readonly<{
    userId: PublicUser['id'];
    requestHeaders: Readonly<IncomingHttpHeaders>;
}>) {
    return toHostOnlyCookies(
        await authClient.createLoginHeaders({
            userId,
            /**
             * Given the current login's cookie, auth-vir extends that login and keeps its start
             * time, which a password change has just made too old to be let in.
             */
            requestHeaders: omitObjectKeys(requestHeaders, [
                'cookie',
            ]),
            isSignUpCookie: false,
        }),
    );
}

/** `set-cookie` values that log the user out. */
export async function createLogoutCookies(requestHeaders: Readonly<IncomingHttpHeaders>) {
    return toHostOnlyCookies(
        await authClient.createLogoutHeaders({
            allCookies: true,
            requestHeaders,
        }),
    );
}
