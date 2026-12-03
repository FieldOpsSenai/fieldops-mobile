const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadTs } = require('./load-ts.cjs');

for (const [width, height, expected] of [[4000, 3000, { width: 1600 }], [2000, 4000, { height: 1600 }], [800, 600, null]]) {
  test(`prepara JPEG ${width}x${height} sem ampliar a imagem`, async () => {
    let resize = null;
    let options;
    const image = { saveAsync: async (opts) => { options = opts; return { base64: 'test' }; }, release() {} };
    const context = { resize(size) { resize = size; }, renderAsync: async () => image, release() {} };
    const { prepareEvidenceImage } = loadTs('src/evidenceImage.ts', {
      'react-native': { Platform: { OS: 'web' } },
      'expo-image-manipulator': { ImageManipulator: { manipulate: () => context }, SaveFormat: { JPEG: 'jpeg' } },
      'expo-file-system': {}, 'expo-crypto': {},
    });
    assert.equal(await prepareEvidenceImage({ uri: 'photo', width, height }), 'data:image/jpeg;base64,test');
    assert.deepEqual(resize, expected);
    assert.equal(options.format, 'jpeg');
    assert.equal(options.compress, 0.7);
  });
}

test('falha na conversão não retorna um arquivo substituto', async () => {
  const { prepareEvidenceImage } = loadTs('src/evidenceImage.ts', {
    'react-native': { Platform: { OS: 'web' } },
    'expo-image-manipulator': { ImageManipulator: { manipulate: () => { throw new Error('Invalid image'); } } },
    'expo-file-system': {}, 'expo-crypto': {},
  });
  await assert.rejects(prepareEvidenceImage({ uri: 'bad', width: 100, height: 100 }), /Invalid image/);
});
