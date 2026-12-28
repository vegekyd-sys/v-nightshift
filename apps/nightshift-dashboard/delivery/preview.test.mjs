import test from 'node:test';
import assert from 'node:assert/strict';
import { wirePreviews } from './preview.js';

function fixture() {
  const tiles = Array.from({length: 8}, (_, i) => {
    const video = Object.assign(new EventTarget(), {
      dataset: { src: 'https://cdn.makaron.app/' + i + '.mp4' },
      removeAttribute(name) { delete this[name]; },
      load() { this.currentTime = 0; this.loads = (this.loads || 0) + 1; },
      pause() { this.paused = true; },
      play() { this.paused = false; return Promise.resolve(); },
    });
    const play = Object.assign(new EventTarget(), { classList: { add() {}, remove() {} }, removeAttribute() {} });
    const parts = {video, '.play': play, '.index': {}, canvas: {getContext: () => null}};
    return {video, click: () => play.dispatchEvent(new Event('click')), querySelector: s => parts[s]};
  });
  let notify;
  wirePreviews(tiles, class {
    constructor(cb) { notify = cb; }
    observe() {}
  });
  const visible = (list) => notify(tiles.map(target => ({ target, isIntersecting: list.includes(target) })));
  const fetching = () => tiles.filter(t => t.video.src);
  return {tiles, visible, fetching};
}

test('eight visible movies share a single poster slot and release finished requests', () => {
  const {tiles, visible, fetching} = fixture();
  visible(tiles);
  assert.deepEqual(fetching(), [tiles[0]]);
  tiles[0].video.dispatchEvent(new Event('loadeddata'));
  assert.equal(tiles[0].video.loads, 1);
  assert.deepEqual(fetching(), [tiles[1]]);
  visible([tiles[7]]);
  assert.deepEqual(fetching(), [tiles[7]]);
  tiles[7].video.dispatchEvent(new Event('error'));
  assert.deepEqual(fetching(), []);
});

test('click preempts covers, starts at zero and switches without leaving a buffering player', () => {
  const {tiles, visible, fetching} = fixture();
  visible(tiles);
  tiles[0].click();
  assert.equal(tiles[0].video.src, tiles[0].video.dataset.src);
  assert.equal(tiles[0].video.paused, false);
  visible(tiles);
  assert.deepEqual(fetching(), [tiles[0]]);
  tiles[0].video.currentTime = 4;
  tiles[3].click();
  assert.equal(tiles[0].video.paused, true);
  assert.equal(tiles[0].video.controls, false);
  assert.deepEqual(fetching(), [tiles[3]]);
  tiles[3].video.dispatchEvent(new Event('error'));
  assert.equal(tiles[3].querySelector('.play').hidden, false);
  tiles[3].click();
  assert.deepEqual(fetching(), [tiles[3]]);
  tiles[0].click();
  assert.equal(tiles[0].video.currentTime, 4);
  visible([]);
});

test('a paused player yields to visible covers; resume stops them immediately', () => {
  const {tiles, visible, fetching} = fixture();
  tiles[2].click();
  visible(tiles);
  const video = tiles[2].video;
  video.pause();
  video.dispatchEvent(new Event('pause'));
  assert.deepEqual(fetching(), [tiles[0], tiles[2]]);
  video.play();
  video.dispatchEvent(new Event('play'));
  assert.deepEqual(fetching(), [tiles[2]]);
});
