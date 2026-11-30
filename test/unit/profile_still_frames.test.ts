import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProfileStillFrames } from '../../src/core/profile/profile_still.ts';

function installCanvasStubs() {
  const revoked: string[] = [];
  let created = 0;
  const globals = globalThis as any;
  const previous = {
    document: globals.document,
    Image: globals.Image,
    create: URL.createObjectURL,
    revoke: URL.revokeObjectURL,
  };
  globals.Image = class {
    naturalWidth = 64;
    naturalHeight = 64;
    src = '';
    decoding = '';
    async decode() {}
  };
  globals.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({ drawImage() {} }),
      toBlob: (resolve: (blob: Blob) => void) => resolve(new Blob(['frame'], { type: 'image/png' })),
    }),
  };
  URL.createObjectURL = () => `blob:still-${++created}`;
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
  return {
    revoked,
    restore() {
      globals.document = previous.document;
      globals.Image = previous.Image;
      URL.createObjectURL = previous.create;
      URL.revokeObjectURL = previous.revoke;
    },
  };
}

test('still frames replace a profile image once converted and are released with their source', async () => {
  const stubs = installCanvasStubs();
  try {
    let ready = 0;
    const stills = new ProfileStillFrames(() => {
      ready++;
    });
    assert.equal(stills.get('blob:avatar'), 'blob:avatar', 'the original image stays visible while converting');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(ready, 1, 'subscribers are notified once the still frame exists');
    assert.equal(stills.get('blob:avatar'), 'blob:still-1');
    assert.equal(stills.get(undefined), undefined);
    stills.release('blob:avatar');
    assert.deepEqual(stubs.revoked, ['blob:still-1'], 'releasing the source revokes its still copy');
  } finally {
    stubs.restore();
  }
});

test('a still frame finished after its source was released is discarded', async () => {
  const stubs = installCanvasStubs();
  try {
    let ready = 0;
    const stills = new ProfileStillFrames(() => {
      ready++;
    });
    stills.get('blob:replaced');
    stills.release('blob:replaced');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(ready, 0);
    assert.deepEqual(stubs.revoked, ['blob:still-1']);
  } finally {
    stubs.restore();
  }
});
