/**
 * The hint of the entrance map was dark grey on dark grey in dark mode (contrast 1.94). Everything written in that component
 * is at least 4.5:1 in both modes.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { colour, colors, contrast, rgb, seenContrast } from './fixtures/contrast';

const { JSDOM } = require('jsdom');
const g = globalThis as any;
const fromHere = createRequire(path.join(__dirname, 'x.js'));
const React = g.React = fromHere('react');
const { renderToStaticMarkup } = fromHere('react-dom/server');

// Leaflet needs a browser, and the map has no text of ours.
const nothing = () => null;
class Icon { static Default = class { static mergeOptions() {} } }
const instead: Record<string, object> = {
  'react-leaflet': { MapContainer: nothing, TileLayer: nothing, Marker: nothing, Popup: nothing, useMapEvent: nothing, useMap: nothing },
  leaflet: { default: { Icon } },
  '../lib/leafletSafePatch': {},
};
const loader = Module as any;
const load = loader._load;
loader._load = function (request: string, ...rest: any[]) {
  return instead[request] ? { __esModule: true, ...instead[request] } : load.call(this, request, ...rest);
};
const Picker = fromHere('../../components/EntrancePinPickerInner.tsx').default;
loader._load = load;

for (const [mode, pages] of [['light', ['#ffffff']], ['dark', [colors.gray[800], colors.gray[900]]]] as const) {
  test(`all of it can be read in ${mode} mode`, () => {
    const dark = mode === 'dark';
    const html = renderToStaticMarkup(React.createElement(Picker, { saleAddress: '12 Oak St', saleLat: 42, saleLng: -85, initialEntranceLat: 42, initialEntranceLng: -85, onChange() {} }));
    const { document, NodeFilter } = new JSDOM(html).window;
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let seen = 0;
    while (texts.nextNode()) {
      if (!texts.currentNode.textContent.trim()) continue;
      seen += 1;
      for (const page of pages) {
        const ratio = seenContrast(texts.currentNode.parentElement, dark, rgb(page));
        assert.ok(ratio >= 4.5, `"${texts.currentNode.textContent}" on ${page}: ${ratio.toFixed(2)}`);
      }
    }
    assert.ok(seen >= 6, `${seen} texts`);

    const names = document.querySelector('input').className.split(/\s+/);
    const ground = colour(names, 'bg', dark, rgb(pages[0]));
    assert.ok(contrast(colour(names, 'text', dark, ground), ground) >= 4.5);
    const hint = names.filter((n: string) => n.includes('placeholder-')).map((n: string) => n.replace('placeholder-', 'text-'));
    assert.ok(contrast(colour(hint, 'text', dark, ground), ground) >= 4.5, 'the example in the box');
  });
}
