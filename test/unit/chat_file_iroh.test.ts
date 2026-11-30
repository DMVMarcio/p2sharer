import assert from 'node:assert/strict';
import { test } from 'node:test';
import { irohFileSignature, validIrohFileOffer, type IrohFileOffer } from '../../src/core/chat/chat_file_iroh.ts';
import { PeerAuthenticator } from '../../src/core/network/peer_auth.ts';
import { GroupRoomManager } from '../../src/p2p/group_room.ts';
import { setupTestDOM } from '../helpers/browser_mocks.ts';

const offer: IrohFileOffer = {
  endpointId: 'a'.repeat(64),
  relayUrl: 'https://relay.example.org./',
  addresses: ['192.0.2.1:4433'],
  token: 'b'.repeat(64),
};

test('Iroh offers are bounded and need at least one route', () => {
  assert.ok(validIrohFileOffer(offer));
  assert.ok(validIrohFileOffer({ ...offer, relayUrl: null }));
  assert.ok(validIrohFileOffer({ ...offer, addresses: [] }));
  assert.ok(!validIrohFileOffer({ ...offer, relayUrl: null, addresses: [] }));
  assert.ok(!validIrohFileOffer({ ...offer, relayUrl: 'http://relay.example.org/' }));
  assert.ok(!validIrohFileOffer({ ...offer, token: 'bad' }));
  assert.ok(!validIrohFileOffer({ ...offer, endpointId: 'x' }));
  assert.ok(!validIrohFileOffer({ ...offer, addresses: Array(9).fill('192.0.2.1:1') }));
});

test('the signed acceptance binds every Iroh field', async () => {
  const auth = await PeerAuthenticator.create('file-iroh-test', 'sender');
  const data = (value: IrohFileOffer) => ['accept', 'request', 'message', null, false, null, irohFileSignature(value)];
  const signature = await auth.signControl('chat-file-control-v3', data(offer));
  assert.ok(await auth.verifyControl('chat-file-control-v3', data(offer), signature, auth.publicKey));
  for (const changed of [
    { ...offer, endpointId: 'c'.repeat(64) },
    { ...offer, relayUrl: 'https://other.example.org./' },
    { ...offer, addresses: ['192.0.2.9:4433'] },
    { ...offer, token: 'd'.repeat(64) },
  ]) {
    assert.ok(!(await auth.verifyControl('chat-file-control-v3', data(changed), signature, auth.publicKey)));
  }
});

test('an accepted Iroh offer streams natively and falls back to WebRTC only before any byte', async () => {
  const dom = setupTestDOM();
  try {
    const manager = new GroupRoomManager('Receiver', 'file-iroh-test', '', false) as any;
    const files = manager.fileTransfers;
    const commands: string[] = [];
    let result = { bytes: 0, error: 'Iroh connection timed out' };
    (window as any).__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (command: string) => {
        commands.push(command);
        return result;
      },
    };
    const session = { peerId: 'sender', messageId: 'message', direction: 'receive', total: 100, offset: 0 };
    files.fileSessions.set('request', session);
    assert.equal(await files.tryReceiveIrohFile('request', session, {}, offer), false);
    assert.deepEqual(commands, ['receive_iroh_chat_file']);
    assert.equal((session as any).direct, false);
    result = { bytes: 30, error: 'Iroh file receive timed out' };
    await assert.rejects(files.tryReceiveIrohFile('request', session, {}, offer), /timed out/);
    assert.equal(session.offset, 30);
  } finally {
    dom.cleanup();
  }
});

test('a WebRTC fallback after an Iroh offer closes it and pauses Iroh only for that peer', async () => {
  const dom = setupTestDOM();
  try {
    const manager = new GroupRoomManager('Sender', 'file-iroh-test', '', false) as any;
    const files = manager.fileTransfers;
    const owner = await PeerAuthenticator.create('file-iroh-test', 'sender');
    const receiver = await PeerAuthenticator.create('file-iroh-test', 'receiver');
    manager.chatAuth = owner;
    manager.chatAuth.getKnownKey = () => receiver.publicKey;
    manager.room = { getPeers: () => ({}) };
    manager.chatHistory = [{ id: 'message', authorKey: owner.publicKey, file: { size: 100 } }];
    const session = {
      peerId: 'receiver',
      messageId: 'message',
      direction: 'send',
      total: 100,
      offset: 0,
      sentOffset: 100,
      direct: true,
      nativeTransport: 'iroh',
    };
    files.fileSessions.set('request', session);
    const calls: string[] = [];
    (window as any).__TAURI_INTERNALS__ = { invoke: async (command: string) => void calls.push(command) };
    manager.fileBulk = { ready: async () => void calls.push('ready') };
    files.sendNextFileChunks = async () => void calls.push('send');
    const signature = await receiver.signControl('chat-file-control-v3', [
      'ready',
      'request',
      'message',
      null,
      false,
      null,
    ]);
    await files.handleFilePacket({ kind: 'ready', requestId: 'request', messageId: 'message', signature }, 'receiver');
    assert.deepEqual(calls, ['cancel_iroh_chat_file', 'ready', 'send']);
    assert.equal(session.direct, false);
    assert.equal(session.sentOffset, 0);
    assert.ok(files.fileIrohRetryAfter.get('receiver') > Date.now());
  } finally {
    dom.cleanup();
  }
});

test('peers advertise and remember Iroh file support through presence', () => {
  const dom = setupTestDOM();
  try {
    (window as any).__TAURI_INTERNALS__ = { invoke: async () => undefined };
    const manager = new GroupRoomManager('Viewer', 'file-iroh-test', '', false) as any;
    assert.deepEqual(manager.buildPresencePayload().transports, ['iroh-file-1']);
    assert.equal(manager.peerSupportsIrohFiles('peer'), false);
  } finally {
    dom.cleanup();
  }
});
