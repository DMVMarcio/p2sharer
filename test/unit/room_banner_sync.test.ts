import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PeerAuthenticator } from '../../src/core/network/peer_auth.ts';
import { RoomAuthority } from '../../src/core/room/room_authority.ts';
import {
  jpegDimensions,
  ROOM_BANNER_HEIGHT,
  ROOM_BANNER_MAX_BYTES,
  ROOM_BANNER_WIDTH,
  validRoomBanner,
  type RoomBannerImage,
} from '../../src/core/room/room_banner_image.ts';
import { RoomBanners } from '../../src/core/room/room_banners.ts';
import { createAuthenticatedInvite, parseRoomInvite } from '../../src/core/room/room_invite.ts';
import { RoomBannerSync } from '../../src/p2p/room_banner_sync.ts';

/** Header of a real JPEG frame; only the size, dimensions and hash are checked before decoding. */
function banner(
  fill: number,
  length = 60_000,
  width = ROOM_BANNER_WIDTH,
  height = ROOM_BANNER_HEIGHT,
): RoomBannerImage {
  const bytes = new Uint8Array(length).fill(fill);
  bytes.set([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 1, 0xff, 0xc0, 0, 17, 8]);
  bytes.set([height >> 8, height & 255, width >> 8, width & 255], 13);
  return { bytes, hash: createHash('sha256').update(bytes).digest('hex') };
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) await new Promise((r) => setTimeout(r, 5));
  assert.ok(condition(), 'condition was not reached');
}

async function room(names: string[]) {
  const created = await createAuthenticatedInvite('Banner room');
  const invite = parseRoomInvite(created.invite)!;
  const members = new Map<
    string,
    {
      auth: PeerAuthenticator;
      authority: RoomAuthority;
      banners: RoomBanners;
      sync: RoomBannerSync;
      links: Set<string>;
    }
  >();
  const sent: { from: string; to: string; kind: string }[] = [];
  for (const name of names) {
    const auth = await PeerAuthenticator.create(invite.roomId, name, name === 'host' ? created.identity : undefined);
    const authority = new RoomAuthority(invite.roomId, invite.rootKey, auth);
    const banners = new RoomBanners();
    const links = new Set(names.filter((other) => other !== name));
    const sync = new RoomBannerSync(
      {
        roomId: invite.roomId,
        authority,
        allowed: (peerId) => links.has(peerId),
        targets: () => [...links],
        send: async (packet, to) => {
          sent.push({ from: name, to, kind: (packet as { kind: string }).kind });
          void members.get(to)!.sync.receive(structuredClone(packet), name);
        },
      },
      banners,
    );
    members.set(name, { auth, authority, banners, sync, links });
  }
  const close = () => members.forEach(({ sync }) => sync.close());
  return { roomId: invite.roomId, get: (name: string) => members.get(name)!, sent, close };
}

test('received banners are bounded before any decoder sees them', async () => {
  const image = banner(1);
  assert.deepEqual(jpegDimensions(image.bytes), { width: ROOM_BANNER_WIDTH, height: ROOM_BANNER_HEIGHT });
  assert.equal(await validRoomBanner(image.bytes, image.hash), true);
  assert.equal(await validRoomBanner(image.bytes, 'a'.repeat(64)), false);
  const huge = banner(1, 1000, 20_000, 20_000);
  assert.equal(await validRoomBanner(huge.bytes, huge.hash), false);
  const heavy = banner(1, ROOM_BANNER_MAX_BYTES + 1);
  assert.equal(await validRoomBanner(heavy.bytes, heavy.hash), false);
  assert.equal(jpegDimensions(new Uint8Array([0xff, 0xd8, 0xff])), null);
});

test('a banner chosen before entering is signed, sent once and relayed without the host', async () => {
  const { roomId, get, sent, close } = await room(['host', 'near', 'far']);
  try {
    get('host').links.delete('far');
    get('far').links.delete('host');
    const image = banner(2);
    await get('host').banners.setShared(roomId, image);
    await get('host').sync.announce('near');
    await until(() => get('far').banners.shared(roomId).shared?.hash === image.hash);
    assert.deepEqual(get('far').banners.shared(roomId).shared?.bytes, image.bytes);
    const requests = sent.filter((packet) => packet.kind === 'request').length;
    await get('host').sync.announce('near');
    await get('near').sync.announce('far');
    assert.equal(sent.filter((packet) => packet.kind === 'request').length, requests);
  } finally {
    close();
  }
});

test('a personal banner choice survives updates until the member follows the room again', async () => {
  const { roomId, get, close } = await room(['host', 'near']);
  try {
    const near = get('near').banners;
    await near.setOverride(roomId, 'none');
    await get('host').banners.setShared(roomId, banner(3));
    await get('host').sync.publish();
    await until(() => near.shared(roomId).shared !== undefined);
    assert.equal(near.view(roomId).overridden, true);
    assert.equal(near.view(roomId).url, undefined);
    await near.setOverride(roomId, undefined);
    assert.ok(near.view(roomId).url);
    await get('host').banners.setShared(roomId, null);
    await get('host').sync.publish();
    await until(() => near.shared(roomId).shared === undefined);
    assert.equal(near.view(roomId).url, undefined);
  } finally {
    close();
  }
});

test('only the host of the epoch can change the banner', async () => {
  const { roomId, get, close } = await room(['host', 'near']);
  try {
    const image = banner(4);
    await get('host').banners.setShared(roomId, image);
    await get('host').sync.publish();
    await until(() => get('near').banners.shared(roomId).shared?.hash === image.hash);
    const current = get('near').banners.shared(roomId).descriptor!;
    await get('near').sync.receive(
      { kind: 'offer', descriptor: { ...current, revision: current.revision + 1 } },
      'host',
    );
    assert.equal(get('near').banners.shared(roomId).descriptor?.revision, current.revision);
    // A member cannot publish its own choice.
    await get('near').banners.setShared(roomId, banner(5));
    await get('near').sync.publish();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(get('host').banners.shared(roomId).shared?.hash, image.hash);
    await assert.rejects(get('near').authority.signBanner('', 0));

    const transfer = await get('near').authority.acceptTransfer(
      await get('host').authority.proposeTransfer(get('near').auth.publicKey, 'near'),
    );
    await get('near').authority.applyTransfer(transfer);
    await get('host').authority.applyTransfer(transfer);
    const replacement = banner(6);
    await get('near').banners.setShared(roomId, replacement);
    await get('near').sync.publish();
    await until(() => get('host').banners.shared(roomId).shared?.hash === replacement.hash);
    assert.equal(get('host').banners.shared(roomId).descriptor?.epoch, 1);
  } finally {
    close();
  }
});
