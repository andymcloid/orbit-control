const test = require('node:test');
const assert = require('node:assert');
const { chooseMode } = require('../lib/display');

const FHD = { width: 1920, height: 1080 };
const mode = (width, height, refresh = 60, current = false) => ({ width, height, refresh, current });
const screen = (...modes) => ({ name: 'HDMI-A-1', enabled: true, modes });

test('a 4K screen is stepped down to Full HD at 60 Hz', () => {
  const m = chooseMode(screen(
    mode(3840, 2160, 60, true), mode(1920, 1080, 120), mode(1920, 1080, 50),
    mode(1920, 1080, 60), mode(1280, 720)), FHD);
  assert.deepStrictEqual([m.width, m.height, m.refresh], [1920, 1080, 60]);
});

test('4K is kept when the panel allows it', () => {
  assert.strictEqual(chooseMode(screen(mode(3840, 2160, 60, true), mode(1920, 1080)),
    { width: 3840, height: 2160 }), null);
});

test('screens at, below or just above the limit are left alone', () => {
  for (const [w, h] of [[1920, 1080], [960, 640], [1920, 1200]]) {
    assert.strictEqual(chooseMode(screen(mode(w, h, 60, true), mode(1280, 720)), FHD), null);
  }
});

test('nothing happens without a smaller mode or with the output off', () => {
  assert.strictEqual(chooseMode(screen(mode(3840, 2160, 60, true)), FHD), null);
  assert.strictEqual(chooseMode({ name: 'HDMI-A-1', enabled: false, modes: [mode(3840, 2160), mode(1920, 1080)] }, FHD), null);
});
