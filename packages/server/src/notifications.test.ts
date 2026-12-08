import {defineNotificationType, type PublicUser, UserRole} from '@agent-storm/common';
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {CommonWebSocketState} from '@rest-vir/api';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

/** The data folder is read when the modules load, so it's set before they're imported. */
const dataDir = mkdtempSync(join(tmpdir(), 'agent-storm-notifications-'));
process.env.AGENT_STORM_DATA_DIR = dataDir;
process.once('exit', () => {
    rmSync(dataDir, {
        recursive: true,
        force: true,
    });
});
const {sendNotification, setNotificationSocket} = await import('./notifications.js');
const {loadAppStateSnapshot} = await import('./app-state.js');

const admin: PublicUser = {
    id: 'admin-1' satisfies string as PublicUser['id'],
    username: 'admin',
    role: UserRole.Admin,
};
const member: PublicUser = {
    id: 'member-1' satisfies string as PublicUser['id'],
    username: 'member',
    role: UserRole.Restricted,
};
const otherMember: PublicUser = {
    id: 'member-2' satisfies string as PublicUser['id'],
    username: 'other',
    role: UserRole.Restricted,
};

/** Opens a window logged in as `user`, and returns the titles of the toasts it gets. */
async function openWindow(user: Readonly<PublicUser>) {
    const titles: string[] = [];
    await setNotificationSocket({
        socket: {
            readyState: CommonWebSocketState.Open,
            send(message) {
                if ('title' in message) {
                    titles.push(message.title);
                }
            },
        },
        user,
        windowState: {
            isActive: false,
            deviceId: '',
            paths: [],
        },
    });
    return titles;
}

describe(sendNotification.name, () => {
    it("shows a notification about an account's record only in that account's windows", async () => {
        const windows = {
            admin: await openWindow(admin),
            member: await openWindow(member),
            otherMember: await openWindow(otherMember),
        };
        const type = defineNotificationType({
            name: 'test',
            pluginId: 'test-plugin',
            label: 'Test',
            description: 'A test notification.',
        });
        await sendNotification({
            type,
            title: 'member thread',
            paths: [
                'member',
            ],
            audience: {
                ownerUserId: member.id,
            },
        });
        await sendNotification({
            type,
            title: 'ownerless thread',
            paths: [
                'ownerless',
            ],
            audience: {},
        });
        await sendNotification({
            type,
            title: 'everyone',
            paths: [
                'everyone',
            ],
        });
        assert.deepEquals(windows, {
            admin: [
                'ownerless thread',
                'everyone',
            ],
            member: [
                'member thread',
                'everyone',
            ],
            otherMember: [
                'everyone',
            ],
        });
    });
});

describe(setNotificationSocket.name, () => {
    it('makes the device of the window the user looks at the one pushes go to', async () => {
        await setNotificationSocket({
            socket: {
                readyState: CommonWebSocketState.Open,
                send() {},
            },
            user: member,
            windowState: {
                isActive: true,
                deviceId: 'computer',
                paths: [],
            },
        });
        assert.deepEquals((await loadAppStateSnapshot()).latestDeviceIds, {
            [member.id]: 'computer',
        });
    });
});
