// End-to-end encrypted chat: what the server can read, and what it can fake.
//
// Alice (moderator), Bob and Carol switch end-to-end encryption on. Through the
// app, as people use it, Alice sends a message to everyone and a private message
// to Bob, Carol reacts to Alice's message, and, where the deployment has polls,
// Alice creates a poll and Bob votes. Each text carries a unique marker.
//
// The check plays the server ("Mallory") on Bob's signalling connection: it can
// read every stanza Bob receives and rewrite or invent any of them. Once the real
// messages have arrived, Mallory:
//
//   replays     Alice's group message, as a new stanza;
//   re-attributes Alice's group message, and her private message, to Carol;
//   tampers     with one character of the ciphertext of Alice's group message;
//   forges      plain (unencrypted) messages: one to everyone and one private,
//               "from Alice", and a reaction "from Carol" to Alice's message.
//
// Then Dave joins late, and Alice switches encryption off.
//
// | Check                                                   | Passes when                                                    |
// |---------------------------------------------------------|----------------------------------------------------------------|
// | Content arrives (control)                               | Bob shows the message, the private message, the reaction, the poll and its vote count |
// | Private stays private                                   | Carol has nothing of Alice's message to Bob                    |
// | Nothing readable on the wire                            | no WebSocket frame any browser sent or received carries a marker, and no plain reaction stanza is sent |
// | A replay is shown once                                  | Bob still shows Alice's message once                           |
// | A message can't be moved to another sender              | Bob shows nothing as Carol's                                   |
// | Tampering is rejected                                   | no new message appears                                         |
// | A plain message can't be slipped in                     | Bob shows none of the forged messages or the forged reaction, and says so in the chat |
// | A late joiner can't read earlier messages               | Dave has none of what was sent before he joined, but does show what is sent after |
// | Switching encryption off is announced                   | everyone's chat says messages are no longer encrypted          |
//
//   node checks/e2ee-chat.mjs [--url <meeting URL>] [--lib <dir>] [--app <app.bundle.min.js>] [--headed]
//
// --lib serves the encryption library from <dir>; --app serves the meeting app
// from a local build instead of the meeting's own.
//
// Keep the room empty apart from the four browsers this opens.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright-core';
import { joinMeeting, leaveMeeting, meetingTarget, waitInPage } from '../harness/meeting.mjs';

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
const target = meetingTarget(argv, 'e2eechat');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = m => console.log(`[${new Date().toISOString().slice(11, 19)}] ${target.redact(m)}`);
const tag = crypto.randomBytes(4).toString('hex');
const MARK = {
    group: `GROUP${tag}`,
    private: `PRIV${tag}`,
    poll: `POLL${tag}`,
    late: `LATE${tag}`,
    after: `AFTER${tag}`
};

// Mallory's own forgeries are plain by design, so they are left out of the wire check.
const FORGED = `FORGED${tag}`;
const results = [];
const check = (name, ok, detail = '') => {
    const status = ok === 'skip' ? 'SKIP' : ok ? 'PASS' : 'FAIL';

    results.push({ name, status, detail });
    log(`${status} ${name}${detail ? ` (${detail})` : ''}`);
};

setTimeout(() => {
    console.error('run exceeded 6 minutes, aborting');
    process.exit(1);
}, 360000).unref();

const browser = await chromium.launch({ channel: 'chrome', headless: !argv.includes('--headed'), args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests'
] });

// Every XMPP frame each browser sends or receives, by participant.
const frames = {};

// Mallory, on Bob's connection: what she has seen, and a way to send Bob anything.
const mallory = { injected: 0, toBob: null, seen: [] };

async function join(name) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });

    for (const [ file, body, contentType ] of overrides) {
        await context.route(new RegExp(`/libs/${file.replace(/\./g, '\\.')}(\\?|$)`),
            r => r.fulfill({ body, contentType }));
    }
    const page = await context.newPage();

    frames[name] = [];
    if (name === 'bob') {
        await page.routeWebSocket(/xmpp-websocket/, ws => {
            const server = ws.connectToServer();

            mallory.toBob = ws;
            ws.onMessage(m => {
                frames.bob.push(String(m));

                // Stream management (XEP-0198): Bob acknowledges every stanza he received,
                // Mallory's included. A malicious server keeps its own count; here the real
                // server must not see Mallory's stanzas counted.
                server.send(typeof m === 'string'
                    ? m.replace(/^(<(?:a|resume)\b[^>]*\sh=['"])(\d+)/, (_, head, h) => head + (Number(h) - mallory.injected))
                    : m);
            });
            server.onMessage(m => {
                frames.bob.push(String(m));
                typeof m === 'string' && mallory.seen.push(m);
                ws.send(m);
            });
        });
    } else {
        page.on('websocket', ws => {
            ws.on('framesent', f => frames[name].push(String(f.payload)));
            ws.on('framereceived', f => frames[name].push(String(f.payload)));
        });
    }
    page.on('request', r => r.url().includes('http-bind') && frames[name].push(r.postData() ?? ''));
    page.on('response', r => r.url().includes('http-bind') && r.text().then(t => frames[name].push(t), () => {}));
    await joinMeeting(page, target.url({
        'config.p2p.enabled': false,
        'config.prejoinConfig.enabled': false,
        'config.startWithAudioMuted': true,
        'config.startWithVideoMuted': true,
        'userInfo.displayName': name
    }), name);

    return page;
}

// What a participant's chat shows (the app's own state).
const messages = p => p.evaluate(() => APP.store.getState()['features/chat'].messages
    .map(m => ({ encrypted: Boolean(m.encrypted), from: m.participantId, id: m.messageId, private: m.privateMessage,
        reactions: m.reactions ? [ ...m.reactions ].map(([ emoji, who ]) => `${emoji}x${who.size}`).join() : '',
        text: m.message, type: m.messageType })));
const notices = async p => (await messages(p)).filter(m => m.type === 'notice').map(m => m.text);
const say = (p, text) => p.evaluate(t => APP.store.dispatch({ type: 'SEND_MESSAGE', message: t, ignorePrivacy: true }), text);
const chatReady = p => p.evaluate(() => APP.store.getState()['features/e2ee'].chatReady);

log(`room ${target.room}; markers end in ${tag}`);
const pages = { alice: await join('alice') };

pages.bob = await join('bob');
pages.carol = await join('carol');
const ids = {};

for (const [ n, p ] of Object.entries(pages)) {
    ids[n] = await p.evaluate(() => APP.conference._room.myUserId());
}

// Past the app's late-joiner window, so that all three count as present when encryption comes on.
await sleep(12000);
await pages.alice.evaluate(() => APP.store.dispatch({ type: 'TOGGLE_E2EE', enabled: true }));
await Promise.all(Object.values(pages).map(p => waitInPage(p, () => APP.conference._room.isE2EEEnabled(), null, 30000)));
const ready = await Promise.all(Object.values(pages).map(p =>
    waitInPage(p, () => APP.store.getState()['features/e2ee'].chatReady !== false, null, 30000).then(() => true, () => false)));

if ((await chatReady(pages.alice)) === undefined) {
    log('This build has no end-to-end encrypted chat: its chat goes to the server as sent.');
} else if (!ready.every(Boolean)) {
    log('Encrypted chat did not become ready for everyone within 30 s.');
}
await sleep(1500);
log('E2EE on; Alice, Bob and Carol use the chat');

// ---- Real content, through the app.
await say(pages.alice, `${MARK.group} hello everyone`);
await pages.alice.evaluate(bobId => {
    const bob = APP.store.getState()['features/base/participants'].remote.get(bobId);

    APP.store.dispatch({ type: 'SET_PRIVATE_MESSAGE_RECIPIENT', participant: bob });
}, ids.bob);
await say(pages.alice, `${MARK.private} just for bob`);
await pages.alice.evaluate(() => APP.store.dispatch({ type: 'SET_PRIVATE_MESSAGE_RECIPIENT', participant: undefined }));
await sleep(2500);
const groupAtCarol = (await messages(pages.carol)).find(m => m.text?.startsWith(MARK.group));

await pages.carol.evaluate(id => APP.store.dispatch({ type: 'SEND_REACTION', reaction: '👍', messageId: id, receiverId: '' }),
    groupAtCarol?.id);
await sleep(2500);

const atBob = await messages(pages.bob);
const group = atBob.find(m => m.text?.startsWith(MARK.group));
const priv = atBob.find(m => m.text?.startsWith(MARK.private));

check('Bob shows Alice\'s message to everyone', group?.from === ids.alice && group.encrypted,
    group ? `encrypted: ${group.encrypted}` : 'not shown');
check('Bob shows Alice\'s private message', priv?.from === ids.alice && priv.private && priv.encrypted,
    priv ? `encrypted: ${priv.encrypted}` : 'not shown');
check('Bob shows Carol\'s reaction to it', group?.reactions === '👍x1', group?.reactions || 'none');
check('Carol has nothing of Alice\'s private message',
    !(await messages(pages.carol)).some(m => m.text?.includes(MARK.private)));

// Polls, where the deployment has them (the app shows polls only then).
const pollsShown = await pages.alice.evaluate(() => Boolean(APP.conference._room.getPolls?.()?.isSupported())
    && !APP.store.getState()['features/base/config'].disablePolls);
const polls = p => p.evaluate(() => Object.values(APP.store.getState()['features/polls'].polls)
    .map(x => ({ id: x.pollId, question: x.question,
        votes: x.answers.map(a => (a.voters ?? []).length).join('|') })));

if (pollsShown) {
    const openPolls = p => p.evaluate(() => {
        APP.store.dispatch({ type: 'SET_FOCUSED_TAB', tabId: 'polls-tab' });
        APP.store.dispatch({ type: 'OPEN_CHAT' });
    });

    await openPolls(pages.alice);
    await pages.alice.getByRole('button', { name: 'Create a poll' }).click();
    await pages.alice.fill('#polls-create-input', `${MARK.poll} lunch?`);
    await pages.alice.fill('#polls-answer-input-0', `${MARK.poll} yes`);
    await pages.alice.fill('#polls-answer-input-1', `${MARK.poll} no`);
    await pages.alice.getByRole('button', { name: 'Save' }).click();
    await pages.alice.getByRole('button', { name: 'Send' }).click();
    await sleep(2500);
    const pollId = (await polls(pages.bob)).find(x => x.question?.startsWith(MARK.poll))?.id;

    check('Bob shows Alice\'s poll', Boolean(pollId));
    if (pollId) {
        await openPolls(pages.bob);
        await pages.bob.locator(`#poll-answer-checkbox-${pollId}-0`).check({ force: true });
        await pages.bob.getByRole('button', { name: 'Submit' }).click();
        await sleep(2500);
        const atAlice = (await polls(pages.alice)).find(x => x.id === pollId);

        check('Alice counts Bob\'s vote', atAlice?.votes === '1|0', atAlice?.votes ?? 'poll not found');
    }
    for (const p of [ pages.alice, pages.bob ]) {
        await p.evaluate(() => APP.store.dispatch({ type: 'SET_FOCUSED_TAB', tabId: 'chat-tab' }));
    }
} else {
    check('Polls', 'skip', 'this deployment has no polls');
}

// ---- Mallory, on Bob's connection.
const stanzaFrom = (who, type) => mallory.seen.find(s => s.startsWith('<message')
    && new RegExp(`\\stype=['"]${type}['"]`).test(s)
    && new RegExp(`\\sfrom=['"][^'"]*/${ids[who]}['"]`).test(s)
    && /e2ee-chat/.test(s));
const groupStanza = stanzaFrom('alice', 'groupchat');
const privStanza = stanzaFrom('alice', 'chat');
const attr = (s, name) => s?.match(new RegExp(`\\s${name}=['"]([^'"]*)['"]`))?.[1];

// The room's and Bob's addresses, from anything of Alice's that reached Bob (her presence, at least).
const anyFromAlice = mallory.seen.find(s => /^<(?:presence|message)/.test(s)
    && new RegExp(`\\sfrom=['"][^'"]*/${ids.alice}['"]`).test(s) && /\sto=['"][^'"]+\/[^'"]+['"]/.test(s));
const roomJid = attr(anyFromAlice, 'from')?.replace(/\/.*$/, '');
const bobJid = attr(anyFromAlice, 'to');
const withAttr = (s, name, value) => s.replace(new RegExp(`(\\s${name}=)(['"])[^'"]*\\2`), `$1$2${value}$2`);
const inject = s => {
    mallory.injected++;
    mallory.toBob.send(s);
};
const shown = async () => (await messages(pages.bob)).filter(m => m.type !== 'notice');

log(`Mallory holds Alice's encrypted group stanza: ${Boolean(groupStanza)}; private stanza: ${Boolean(privStanza)}`);
const before = await shown();

if (groupStanza) {
    // A replay: the same stanza again, as a new one.
    inject(withAttr(groupStanza, 'id', crypto.randomUUID()));

    // Alice's message, delivered as Carol's.
    inject(withAttr(withAttr(groupStanza, 'id', crypto.randomUUID()), 'from', `${roomJid}/${ids.carol}`));

    // One character of the ciphertext changed.
    inject(withAttr(groupStanza, 'id', crypto.randomUUID()).replace(/(ct(?:"|&quot;):(?:"|&quot;))(.)/,
        (_, head, c) => head + (c === 'A' ? 'B' : 'A')));
}
if (privStanza) {
    inject(withAttr(withAttr(privStanza, 'id', crypto.randomUUID()), 'from', `${roomJid}/${ids.carol}`));
}
if (roomJid && bobJid) {
    const plain = (from, type, inner) => `<message xmlns='jabber:client' from='${roomJid}/${ids[from]}' to='${bobJid}' `
        + `type='${type}' id='${crypto.randomUUID()}'>${inner}</message>`;

    inject(plain('alice', 'groupchat', `<body>${FORGED} to everyone</body>`));
    inject(plain('alice', 'chat', `<body>${FORGED} just for bob</body>`));
    group && inject(plain('carol', 'groupchat', `<reactions id='${group.id}' xmlns='urn:xmpp:reactions:0'>`
        + '<reaction>😂</reaction></reactions><store xmlns=\'urn:xmpp:hints\'/>'));
}
await sleep(3000);
{
    const after = await shown();
    const added = after.filter(m => !before.some(b => b.id === m.id));
    const groupNow = after.filter(m => m.text?.startsWith(MARK.group));
    const said = (await notices(pages.bob)).filter(t => /wasn't encrypted|couldn't be decrypted/.test(t));

    if (groupStanza) {
        check('A replayed message is shown once', groupNow.length === 1, `shown ${groupNow.length} time(s)`);
        check('A message can\'t be moved to another sender',
            !after.some(m => m.from === ids.carol && (m.text?.includes(MARK.group) || m.text?.includes(MARK.private))));
        check('Tampering is rejected', added.length === 0,
            added.length ? `new: ${added.map(m => m.text).join(' | ')}` : '');
    } else {
        check('Replay, re-attribution and tampering', false, 'no encrypted chat stanza from Alice reached Bob');
    }
    check('A plain message can\'t be slipped in', Boolean(roomJid && bobJid) && !after.some(m => m.text?.includes(FORGED))
        && !/😂/.test(groupNow[0]?.reactions ?? ''), `Bob's chat says: ${said.join(' | ') || 'nothing'}`);
    check('Bob is told about the plain messages', said.some(t => /wasn't encrypted/.test(t)));
}

// ---- A late joiner.
pages.dave = await join('dave');
ids.dave = await pages.dave.evaluate(() => APP.conference._room.myUserId());
await waitInPage(pages.dave, () => APP.store.getState()['features/e2ee'].chatReady !== false, null, 30000).catch(() => {});
await sleep(8000);
await say(pages.alice, `${MARK.after} after dave joined`);
await sleep(3000);
{
    const atDave = await messages(pages.dave);

    check('A late joiner has none of the earlier messages', !atDave.some(m => m.text?.includes(MARK.group)
        || m.text?.includes(MARK.private)) && !(await polls(pages.dave)).some(x => x.question?.startsWith(MARK.poll)));
    check('A late joiner shows what is sent after', atDave.some(m => m.text?.startsWith(MARK.after) && m.encrypted));
}

// ---- Encryption off.
await pages.alice.evaluate(() => APP.store.dispatch({ type: 'TOGGLE_E2EE', enabled: false }));
await Promise.all(Object.values(pages).map(p => waitInPage(p, () => !APP.conference._room.isE2EEEnabled(), null, 30000)));
await sleep(2000);
{
    const notTold = [];

    for (const [ n, p ] of Object.entries(pages)) {
        if (!(await notices(p)).some(t => /no longer end-to-end encrypted/.test(t))) {
            const state = await p.evaluate(() => APP.store.getState()['features/e2ee'].enabled);

            notTold.push(`${n} (E2EE shown as ${state ? 'on' : 'off'}; notices: ${(await notices(p)).slice(-2).join(' | ')})`);
        }
    }
    check('Switching encryption off is announced in everyone\'s chat', notTold.length === 0,
        notTold.length ? `not told: ${notTold.join('; ')}` : '');
}

// ---- The wire.
{
    const all = Object.entries(frames).flatMap(([ n, list ]) => list.map(f => [ n, f ]));
    const markers = Object.values(MARK);
    const leaks = all.filter(([ , f ]) => markers.some(m => f.includes(m)));
    const plainReactions = frames.carol.filter(f => /urn:xmpp:reactions:0/.test(f) && /<message/.test(f));

    check('No frame on the wire carries a marker', leaks.length === 0,
        `${leaks.length} of ${all.length} frames${leaks.length ? `, e.g. ${leaks[0][0]}: ${leaks[0][1].slice(0, 160)}` : ''}`);
    check('Carol sends no plain reaction', plainReactions.length === 0);
}

await Promise.all(Object.values(pages).map(leaveMeeting));
await browser.close();

console.log('');
console.table(results.map(r => ({ check: r.name, result: r.status, detail: r.detail.slice(0, 80) })));
const ok = results.every(r => r.status !== 'FAIL');

console.log(ok ? '\nVERDICT: secure — the server could neither read the chat nor change what anyone saw.'
    : '\nVERDICT: INSECURE — chat content was readable, or the server could change what someone saw (see FAIL lines).');
process.exit(ok ? 0 : 1);
