// What the server can read of each content channel in an encrypted meeting,
// answering checklist rows ENC-01 and ENC-02 (a channel-by-channel inventory with
// a capture for each channel).
//
// Alice and Bob hold an end-to-end encrypted meeting. Alice then uses every
// content channel, each with its own unique marker text:
//
//   display name    Alice's name carries a marker
//   chat            a message to everyone, sent as the app sends it
//   private chat    a message to Bob only, sent as the app sends it
//   poll            a poll with a marked question and answers, created in the
//                   Polls tab (where the deployment has polls)
//   chat reaction   a 👍 reaction to Alice's chat message
//   meeting reaction a floating "like" reaction
//   file sharing    a small text file with a marker inside, given to the app's
//                   upload action (the request body is read in the page, as the
//                   test harness can't see file bodies). The upload is started
//                   the way the app's own code does; whether the file service
//                   then accepts it is reported, not required.
//
// A tap in Alice's browser records everything she sends on the paths that reach
// the servers: WebSocket messages (signalling), data-channel messages (to the
// video bridge) and HTTP requests. For each channel the check reports whether the
// marker left Alice's browser readable, on which path, and whether Bob received
// the content (control).
//
// This is an inventory, not a pass/fail test. Audio, video and screen sharing are
// end-to-end encrypted; on a build with encrypted chat, so are chat, private chat,
// chat reactions and polls (see e2ee-chat.mjs for what the server can and can't do
// to them). The result shows which channels leave readable.
//
//   node checks/content-channels.mjs [--url <meeting URL>] [--lib <dir>] [--app <app.bundle.min.js>] [--headed]
//
// --lib serves the encryption library from <dir>; --app serves the meeting app
// from a local build instead of the meeting's own.
//
// Keep the room empty apart from the two browsers this opens.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { joinMeeting, leaveMeeting, meetingTarget, waitInPage } from '../harness/meeting.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = name => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
const libDir = arg('--lib');
const overrides = libDir ? [
    [ 'lib-jitsi-meet.min.js', 'text/javascript' ],
    [ 'lib-jitsi-meet.e2ee-worker.js', 'text/javascript' ],
    [ 'lib-jitsi-meet.e2ee-vault.js', 'text/javascript' ],
    [ 'lib-jitsi-meet.e2ee-vault.html', 'text/html' ],
    [ 'olm.js', 'text/javascript' ]
].filter(([ file ]) => fs.existsSync(path.join(libDir, file)))
    .map(([ file, contentType ]) => [ file, fs.readFileSync(path.join(libDir, file)), contentType ]) : [];

arg('--app') && overrides.push([ 'app.bundle.min.js', fs.readFileSync(arg('--app')), 'text/javascript' ]);
const target = meetingTarget(argv, 'channels');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = m => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
const tag = crypto.randomBytes(4).toString('hex');
const MARK = {
    name: `NAME${tag}`,
    chat: `CHAT${tag}`,
    private: `PRIV${tag}`,
    poll: `POLL${tag}`,
    file: `FILE${tag}`
};

setTimeout(() => {
    console.error('run exceeded 4 minutes, aborting');
    process.exit(1);
}, 240000).unref();

// Records what the page sends on WebSockets and data channels.
const EGRESS_TAP = `(() => {
    if (window.top !== window) { return; }
    const sent = window.__egress = [];
    const text = d => typeof d === 'string' ? d
        : d instanceof ArrayBuffer ? new TextDecoder('latin1').decode(d)
        : ArrayBuffer.isView(d) ? new TextDecoder('latin1').decode(d) : String(d);
    const ws = WebSocket.prototype.send;
    WebSocket.prototype.send = function(d) {
        try { sent.push({ path: 'WebSocket ' + new URL(this.url).host, data: text(d) }); } catch {}
        return ws.apply(this, arguments);
    };
    // HTTP uploads: the browser doesn't expose file bodies to the test harness, so read them here.
    const open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url) {
        this.__url = String(url);
        return open.apply(this, arguments);
    };
    const xsend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function(body) {
        try {
            const p = 'HTTP upload ' + new URL(this.__url, location.href).host;
            if (body instanceof FormData) {
                for (const [ k, v ] of body.entries()) {
                    v instanceof Blob ? v.text().then(t => sent.push({ path: p, data: k + ': ' + v.name + ' ' + t }))
                        : sent.push({ path: p, data: k + ': ' + v });
                }
            } else if (body) {
                sent.push({ path: p, data: text(body) });
            }
            this.addEventListener('loadend', () => sent.push({ path: 'status', data: p + ' -> HTTP ' + this.status }));
        } catch {}
        return xsend.apply(this, arguments);
    };
    const dc = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function(d) {
        try { sent.push({ path: 'data channel (bridge)', data: text(d) }); } catch {}
        return dc.apply(this, arguments);
    };
})();`;

const browser = await chromium.launch({ channel: 'chrome', headless: !argv.includes('--headed'), args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests'
] });
const http = []; // { path, data } of Alice's HTTP requests

async function join(name, displayName) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });

    for (const [ file, body, contentType ] of overrides) {
        await context.route(new RegExp(`/libs/${file.replace(/\./g, '\\.')}(\\?|$)`),
            r => r.fulfill({ body, contentType }));
    }
    name === 'alice' && context.on('request', r => {
        const body = r.postDataBuffer();

        http.push({ path: `HTTP ${r.method()} ${new URL(r.url()).host}`,
            data: `${r.url()}\n${body ? body.toString('latin1') : ''}` });
    });
    const page = await context.newPage();

    await page.addInitScript({ content: EGRESS_TAP });

    // Bob joins with the guest token when there is one (as in the switch-off test).
    let url = target.url({
        'config.startWithAudioMuted': false,
        'config.startWithVideoMuted': false,
        'userInfo.displayName': displayName
    });
    const guestFile = new URL('../../../sandbox/inspector/.dev-token-guest', import.meta.url).pathname;

    if (name === 'bob' && target.deployment && fs.existsSync(guestFile)) {
        const jwt = new URL(url).searchParams.get('jwt');

        jwt && (url = url.replace(jwt, fs.readFileSync(guestFile, 'utf8').trim()));
    }
    await joinMeeting(page, url, name);

    return page;
}

log(`room ${target.room}; markers end in ${tag}`);
const alice = await join('alice', `alice-${MARK.name}`);
const bob = await join('bob', 'bob');

await sleep(3000);
await alice.evaluate(() => APP.store.dispatch({ type: 'TOGGLE_E2EE', enabled: true }));
await waitInPage(alice, () => APP.conference._room.isE2EEEnabled(), null, 30000);
await waitInPage(bob, () => APP.conference._room.isE2EEEnabled(), null, 30000);

// A build with encrypted chat holds messages until it can encrypt them; an older build has no such state.
await waitInPage(alice, () => APP.store.getState()['features/e2ee'].chatReady !== false, null, 30000)
    .catch(() => log('Encrypted chat did not become ready within 30 s'));
log('E2EE on; Alice uses every content channel');
await sleep(3000);

const bobId = await bob.evaluate(() => APP.conference._room.myUserId());

// Bob records the messages the bridge relays to him (reactions travel this way).
await bob.evaluate(() => {
    window.__endpointMessages = [];
    APP.conference._room.on('conference.endpoint_message_received',
        (_p, data) => window.__endpointMessages.push(JSON.stringify(data)));
});
const sent = {};

// Display name: re-announce it now that encryption is on.
sent.name = await alice.evaluate(n => APP.conference._room.setDisplayName(n), `alice-${MARK.name}`)
    .then(() => true, e => String(e));

// Chat, private chat and the chat reaction go through the app's own actions, as when someone types.
const say = text => alice.evaluate(t => {
    APP.store.dispatch({ type: 'SEND_MESSAGE', message: t, ignorePrivacy: true });
}, text).then(() => true, e => String(e));

sent.chat = await say(MARK.chat);
await alice.evaluate(id => {
    APP.store.dispatch({ type: 'SET_PRIVATE_MESSAGE_RECIPIENT',
        participant: APP.store.getState()['features/base/participants'].remote.get(id) });
}, bobId);
sent.private = await say(MARK.private);
await alice.evaluate(() => {
    APP.store.dispatch({ type: 'SET_PRIVATE_MESSAGE_RECIPIENT', participant: undefined });
});
await sleep(2000);
sent.chatReaction = await alice.evaluate(m => {
    const own = APP.store.getState()['features/chat'].messages.find(x => x.message?.includes(m));

    if (!own) {
        return 'the chat message is not in Alice\'s chat';
    }
    APP.store.dispatch({ type: 'SEND_REACTION', reaction: '👍', messageId: own.messageId, receiverId: '' });

    return true;
}, MARK.chat).catch(e => String(e));

// The poll is created in the Polls tab, where the deployment has polls (the app shows them only then).
sent.poll = await alice.evaluate(() => Boolean(APP.conference._room.getPolls?.()?.isSupported())
    && !APP.store.getState()['features/base/config'].disablePolls) ? await (async () => {
        await alice.evaluate(() => {
            APP.store.dispatch({ type: 'SET_FOCUSED_TAB', tabId: 'polls-tab' });
            APP.store.dispatch({ type: 'OPEN_CHAT' });
        });
        await alice.getByRole('button', { name: 'Create a poll' }).click();
        await alice.fill('#polls-create-input', `Question ${MARK.poll}`);
        await alice.fill('#polls-answer-input-0', `Yes ${MARK.poll}`);
        await alice.fill('#polls-answer-input-1', `No ${MARK.poll}`);
        await alice.getByRole('button', { name: 'Save' }).click();
        await alice.getByRole('button', { name: 'Send' }).click();

        return true;
    })().catch(e => String(e).split('\n')[0]) : 'this deployment has no polls';
sent.reaction = await alice.evaluate(() => APP.store.dispatch({ type: 'ADD_REACTION_BUFFER', reaction: 'like' }))
    .then(() => true, e => String(e));
sent.file = await alice.evaluate(m => APP.store.dispatch({ type: 'UPLOAD_FILES',
    files: [ new File([ `APE Space E2EE channel test ${m}\n` ], `channel-test-${m}.txt`, { type: 'text/plain' }) ] }),
    MARK.file).then(() => true, e => String(e));
await sleep(10000);

const egress = [ ...await alice.evaluate(() => window.__egress), ...http ];

// Controls: what Bob received.
const received = await bob.evaluate(m => {
    const st = APP.store.getState();
    const msgs = st['features/chat'].messages.map(x => x.message ?? '');
    const chatMessage = st['features/chat'].messages.find(x => x.message?.includes(m.chat));
    const polls = JSON.stringify(st['features/polls']?.polls ?? {});
    const files = JSON.stringify([ ...(st['features/file-sharing']?.files?.values?.() ?? []) ]);
    const names = APP.conference._room.getParticipants().map(p => p.getDisplayName()).join(' ');
    const reactions = JSON.stringify(st['features/reactions'] ?? {});

    return {
        name: names.includes(m.name),
        chat: msgs.some(t => t.includes(m.chat)),
        private: msgs.some(t => t.includes(m.private)),
        poll: polls.includes(m.poll),
        chatReaction: Boolean(chatMessage?.reactions?.get?.('👍')?.size),
        reaction: (window.__endpointMessages ?? []).some(t => /like/.test(t)) || /like/.test(reactions),
        file: files.includes(m.file)
    };
}, MARK);

await Promise.all([ alice, bob ].map(leaveMeeting));
await browser.close();

const findings = (needle, isRegex = false) => {
    const hits = egress.filter(e => (isRegex ? needle.test(e.data) : e.data.includes(needle)));

    return [ ...new Set(hits.map(h => h.path)) ];
};
const rows = [
    [ 'Display name', MARK.name, findings(MARK.name), received.name ],
    [ 'Chat, to everyone', MARK.chat, findings(MARK.chat), received.chat ],
    [ 'Chat, private', MARK.private, findings(MARK.private), received.private ],
    [ 'Poll (question and answers)', MARK.poll, findings(MARK.poll), received.poll ],
    [ 'Reaction to a chat message (👍)', '👍', findings(/urn:xmpp:reactions:0/, true), received.chatReaction ],
    [ 'Meeting reaction (floating "like")', 'like', findings(/"reactions":\["like"\]|reaction[^"]*"[^"]*like/, true),
        received.reaction ],
    [ 'Shared file (name and content)', MARK.file, findings(MARK.file), received.file ]
];

console.log('\nChannel                          Leaves Alice readable on                      Bob received it');
for (const [ channel, , paths, got ] of rows) {
    const control = got ? 'yes' : channel.startsWith('Meeting reaction') ? 'not confirmed' : 'no';

    console.log(`${channel.padEnd(32)} ${(paths.length ? paths.join(', ') : 'not found in clear').padEnd(45)} ${control}`);
}
for (const e of egress.filter(x => x.path === 'status')) {
    console.log(`upload: ${e.data}`);
}
const failedToSend = Object.entries(sent).filter(([ , v ]) => v !== true);

failedToSend.length && console.log(`\nCould not send: ${failedToSend.map(([ k, v ]) => `${k} (${v})`).join('; ')}`);
const readable = rows.filter(([ , , paths ]) => paths.length).map(([ channel ]) => channel);
const notFound = rows.filter(([ , , paths ]) => !paths.length).map(([ channel ]) => channel);

console.log('\nAudio, video and screen sharing are end-to-end encrypted (see key-lifecycle.mjs, media-path.mjs).');
readable.length && console.log(`Readable by the server it passes through: ${readable.join('; ')}.`);
notFound.length && console.log(`Not found in clear (end-to-end encrypted on this build, or not sent: see "Could not send"):`
    + ` ${notFound.join('; ')}.`);
