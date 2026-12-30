/**
 * Step 1 of create-sale without a mouse: the kind of sale, the closest fit and the charity box. And what the page needs for
 * everyone to read it: names on its switches, enough contrast in its messages, icons that show in the dark theme.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SaleTypePicker, { radioForKey } from '../../components/SaleTypePicker';
import { getSubtypesFor } from '../sale-subtypes';
import { SALE_TYPES, type SaleTypeKey } from '../saleTypeChoice';

const read = (name: string) => fs.readFileSync(path.join(__dirname, '../..', name), 'utf8');
const c = { surface: '', surfaceElevated: '', border: '', borderStrong: '', text: '', textDim: '', accent: '', accentSoft: '', accentInk: '', chipBg: '' };
const tiles = (Object.keys(SALE_TYPES) as SaleTypeKey[]).map((key) => ({
  key, label: SALE_TYPES[key], desc: `About ${key}`, icon: '*', subs: getSubtypesFor(key), hasCharityToggle: key === 'ESTATE',
}));

/** The picker with the form behind it, driven through the handlers of the elements it renders. */
function picker(start: { saleType?: string; saleSubtype?: string; isCharitySale?: boolean } = {}) {
  const form = { saleType: '', saleSubtype: '', isCharitySale: false, ...start };
  let focused = '';
  const element = () => SaleTypePicker({
    tiles, c, ...form,
    onType: (type) => Object.assign(form, form.saleType === type ? {} : { saleType: type, saleSubtype: getSubtypesFor(type)[0]?.value ?? '' }),
    onSubtype: (saleSubtype) => Object.assign(form, { saleSubtype }),
    onCharity: (isCharitySale) => Object.assign(form, { isCharitySale }),
  });
  const all = (node: any): any[] =>
    Array.isArray(node) ? node.flatMap(all) : node?.props ? [node, ...all(node.props.children)] : [];
  const byRole = (role: string) => all(element()).filter((n) => n.props.role === role);
  return {
    form,
    html: () => renderToStaticMarkup(React.createElement(() => element())),
    /** Where Tab stops, in order. */
    stops: () => all(element()).filter((n) => n.props.tabIndex === 0).map((n) => n.props.id ?? n.props.role),
    focused: () => focused,
    press(target: string, key: string, over = {}) {
      const node = [...byRole('radio'), ...byRole('checkbox')].find((n) => n.props.id === target || n.props.role === target);
      assert.ok(node, `no ${target}`);
      let prevented = false;
      node.props.onKeyDown({
        key, preventDefault: () => { prevented = true; }, ...over,
        currentTarget: { ownerDocument: { getElementById: (id: string) => ({ focus: () => { focused = id; } }) } },
      });
      return prevented;
    },
  };
}

test('Tab reaches the first kind of sale, and Space or Enter picks it', () => {
  for (const key of [' ', 'Enter']) {
    const p = picker();
    assert.deepEqual(p.stops(), ['sale-type-ESTATE']); // the tiles could only be clicked
    assert.equal(p.press('sale-type-ESTATE', key), true);
    assert.deepEqual([p.form.saleType, p.form.saleSubtype], ['ESTATE', 'estate']);
  }
});

test('the arrow keys move, pick and take the focus along, round the end too', () => {
  const p = picker({ saleType: 'ESTATE', saleSubtype: 'estate' });
  p.press('sale-type-ESTATE', 'ArrowDown');
  assert.deepEqual([p.form.saleType, p.focused()], ['YARD', 'sale-type-YARD']);
  p.press('sale-type-YARD', 'ArrowLeft');
  p.press('sale-type-ESTATE', 'ArrowUp');
  assert.deepEqual([p.form.saleType, p.focused()], ['BOOTH', 'sale-type-BOOTH']);
  p.press('sale-type-BOOTH', 'ArrowRight');
  assert.equal(p.form.saleType, 'ESTATE');
  assert.deepEqual([radioForKey('Tab', 0, 3), radioForKey('a', 0, 3), radioForKey('ArrowDown', 2, 3)], [null, null, 0]);
  assert.equal(p.press('sale-type-ESTATE', 'Tab'), false); // Tab still leaves the group
  assert.equal(p.press('sale-type-ESTATE', 'ArrowLeft', { altKey: true }), false); // back in the browser
  assert.equal(p.form.saleType, 'ESTATE');
});

test('then Tab goes to the closest fit and to the charity box, each one stop', () => {
  const p = picker({ saleType: 'ESTATE', saleSubtype: 'downsizing' });
  assert.deepEqual(p.stops(), ['sale-type-ESTATE', 'sale-subtype-downsizing', 'checkbox']);
  p.press('sale-subtype-downsizing', 'ArrowDown');
  assert.deepEqual([p.form.saleSubtype, p.form.saleType, p.focused()], ['liquidation', 'ESTATE', 'sale-subtype-liquidation']);
  assert.equal(p.press('checkbox', ' '), true);
  assert.equal(p.form.isCharitySale, true);
  p.press('checkbox', ' ');
  assert.equal(p.form.isCharitySale, false);
  assert.deepEqual(picker({ saleType: 'YARD', saleSubtype: 'yard' }).stops(), ['sale-type-YARD', 'sale-subtype-yard']);
  assert.deepEqual(picker({ saleType: 'BOOTH' }).stops(), ['sale-type-BOOTH']);
});

test('a screen reader gets two named groups with one checked radio each, and nothing it could press inside a radio', () => {
  const page = picker({ saleType: 'YARD', saleSubtype: 'moving' }).html();
  assert.equal(page.match(/role="radiogroup"/g)!.length, 2);
  assert.match(page, /role="radiogroup" aria-label="What kind of sale" aria-required="true"/);
  assert.match(page, /role="radiogroup" aria-labelledby="sale-type-YARD-fit"/);
  assert.equal(page.match(/role="radio"/g)!.length, 7 + 2);
  assert.equal(page.match(/role="radio" aria-checked="true"/g)!.length, 2);
  for (const id of ['sale-type-YARD', 'sale-subtype-moving']) assert.match(page, new RegExp(`id="${id}" role="radio" aria-checked="true" tabindex="0"`));
  assert.match(picker({ saleType: 'ESTATE', isCharitySale: true }).html(), /role="checkbox" aria-checked="true"/);
  assert.doesNotMatch(page, /<button|<input/);

  const nested = (node: any, inRadio: boolean): boolean => {
    if (Array.isArray(node)) return node.some((n) => nested(n, inRadio));
    if (!node?.props) return false;
    if (inRadio && (node.props.role || node.props.onClick || node.props.tabIndex !== undefined)) return true;
    return nested(node.props.children, inRadio || node.props.role === 'radio');
  };
  assert.equal(nested(SaleTypePicker({ tiles, c, saleType: 'ESTATE', saleSubtype: 'estate', isCharitySale: false, onType: () => {}, onSubtype: () => {}, onCharity: () => {} }), false), false);
});

test('whatever has the focus shows it', () => {
  const page = picker({ saleType: 'ESTATE', saleSubtype: 'estate' }).html();
  for (const tag of page.match(/<div[^>]*tabindex="[^>]*>/g)!) assert.match(tag, /focus-visible:outline-2/);
  // The boxes of the page hid the ring of the site (styles/globals.css) with a style of their own.
  assert.doesNotMatch(read('pages/organizer/create-sale.tsx'), /outline: 'none'/);
});

test('create-sale uses it, and only a suggested name goes when the kind changes', () => {
  const create = read('pages/organizer/create-sale.tsx');
  assert.match(create, /<SaleTypePicker\s+tiles=\{SALE_TYPE_TILES\}/);
  assert.match(create, /if \(form\.saleType === saleType\) return form;/);
  assert.match(create, /title: suggested \? '' : form\.title/);
});

// ── what the page needs to be read ──

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
};

test('error messages on create-sale have a contrast of 4.5 on every background, in both themes', () => {
  const create = read('pages/organizer/create-sale.tsx');
  assert.doesNotMatch(create, /#D44/); // 3.97 light, 4.21 dark
  for (const theme of ['DARK', 'LIGHT']) {
    const block = new RegExp(`const ${theme} = \\{([\\s\\S]*?)\\n\\};`).exec(create)![1];
    const color = (name: string) => new RegExp(`\\b${name}: '(#[0-9A-Fa-f]{6})'`).exec(block)![1];
    for (const bg of ['bg', 'surface', 'surfaceElevated']) {
      assert.ok(contrast(color('error'), color(bg)) >= 4.5, `${theme} ${bg}: ${contrast(color('error'), color(bg)).toFixed(2)}`);
    }
  }
  assert.equal(create.match(/role="alert" style=\{\{ fontSize: 11, color: c\.error/g)!.length, 3);
});

test('warnings on create-sale have a contrast of 4.5 on every background, in both themes', () => {
  const create = read('pages/organizer/create-sale.tsx');
  for (const theme of ['DARK', 'LIGHT']) {
    const block = new RegExp(`const ${theme} = \\{([\\s\\S]*?)\\n\\};`).exec(create)![1];
    const color = (name: string) => new RegExp(`\\b${name}: '(#[0-9A-Fa-f]{6})'`).exec(block)![1];
    for (const bg of ['bg', 'surface', 'surfaceElevated']) {
      const found = contrast(color('warn'), color(bg));
      assert.ok(found >= 4.5, `${theme} ${bg}: ${found.toFixed(2)}`);
    }
  }
  // The orange of the brand, not one of its own.
  assert.match(create, /warn: '#9A3412'/);
  assert.match(read('tailwind.config.js'), /700: '#9A3412'/);
});

test('"Above target" and the other greens on create-sale have a contrast of 4.5, in both themes', () => {
  const create = read('pages/organizer/create-sale.tsx');
  for (const theme of ['DARK', 'LIGHT']) {
    const block = new RegExp(`const ${theme} = \\{([\\s\\S]*?)\\n\\};`).exec(create)![1];
    const color = (name: string) => new RegExp(`\\b${name}: '(#[0-9A-Fa-f]{6})'`).exec(block)![1];
    // The page, the cards, and accentInk: the tick on a step that is done.
    for (const other of ['bg', 'surface', 'surfaceElevated', 'accentInk']) {
      const found = contrast(color('success'), color(other));
      assert.ok(found >= 4.5, `${theme} ${other}: ${found.toFixed(2)}`); // was 4.48 on the light page
    }
  }
  // The green of the site, not one of its own.
  assert.match(create, /success: '#3E6E53'/);
  assert.match(read('tailwind.config.js'), /600: '#3E6E53'/);
});

test('small helper text on create-sale and edit-sale has a contrast of 4.5 on every background, in both themes', () => {
  const create = read('pages/organizer/create-sale.tsx');
  const mix = (rgb: number[], a: number, bg: string) =>
    '#' + rgb.map((v, i) => Math.round(v * a + parseInt(bg.slice(1 + 2 * i, 3 + 2 * i), 16) * (1 - a)).toString(16).padStart(2, '0')).join('');
  for (const theme of ['DARK', 'LIGHT']) {
    const block = new RegExp(`const ${theme} = \\{([\\s\\S]*?)\\n\\};`).exec(create)![1];
    const hex = (name: string) => new RegExp(`\\b${name}: '(#[0-9A-Fa-f]{6})'`).exec(block)![1];
    const [r, g, b, a] = /textDim: 'rgba\(([^)]+)\)'/.exec(block)![1].split(',').map(Number);
    const [cr, cg, cb, ca] = /chipBg: 'rgba\(([^)]+)\)'/.exec(block)![1].split(',').map(Number);
    for (const bg of ['bg', 'surface', 'surfaceElevated']) {
      for (const under of [hex(bg), mix([cr, cg, cb], ca, hex(bg))]) {
        const found = contrast(mix([r, g, b], a, under), under);
        assert.ok(found >= 4.5, `${theme} ${bg}: ${found.toFixed(2)}`);
      }
    }
  }
  // "Times are in your local timezone." was 2.5 light and 3.5 dark. The faint colour is only for buttons that are off.
  assert.match(create, /color: c\.textDim[^>]*>\s*Times are in your local timezone\./);
  const faint = create.split('\n').filter((line) => line.includes('c.textFaint'));
  assert.deepEqual(faint.map((line) => line.trim()), ['color: nextDisabled ? c.textFaint : c.accentInk,', 'color: isSubmitting ? c.textFaint : c.accentInk,']);
  assert.doesNotMatch(read('components/SaleTypePicker.tsx'), /textFaint/);

  // edit-sale: "(optional. Helps shoppers find you)" was gray-500, 3.67 on its dark page, and warm-400, 1.99 on white.
  const edit = read('pages/organizer/edit-sale/[id].tsx');
  assert.doesNotMatch(edit, /(?<!placeholder-)text-warm-400|dark:text-gray-500/);
  assert.match(edit, /Neighborhood <span className="text-warm-600 dark:text-gray-400/);
  assert.ok(contrast('#9ca3af', '#111827') >= 4.5 && contrast('#6B5A42', '#FFFFFF') >= 4.5);
  // The lines under its settings were warm-500, 4.49 on white. Those of the cover photo and the location were warm-400.
  assert.ok(contrast('#8B7355', '#FFFFFF') < 4.5);
  for (const name of ['pages/organizer/edit-sale/[id].tsx', 'components/SaleCoverPhotoManager.tsx', 'components/TreasureHuntQRManager.tsx', 'components/LocationSelector.tsx']) {
    assert.doesNotMatch(read(name), /(?<!placeholder-)text-warm-[45]00|dark:text-gray-500/, name);
  }
});

test('every switch on create-sale has a name', () => {
  const switches = read('pages/organizer/create-sale.tsx').split('<ToggleSwitch\n').slice(1).map((s) => s.slice(0, s.indexOf('/>')));
  assert.equal(switches.length, 4);
  const names = switches.map((s) => /label="([^"]+)"/.exec(s)?.[1]);
  assert.ok(names.every(Boolean) && new Set(names).size === 4, String(names));
});

test('the icons in date and time boxes follow the dark theme on every page', () => {
  const css = read('styles/globals.css');
  const rule = /((?:\s*\.dark input\[type='[a-z-]+'\],?)+)\s*\{\s*color-scheme: dark;/.exec(css)![1];
  for (const type of ['date', 'time', 'datetime-local']) assert.ok(rule.includes(`.dark input[type='${type}']`), type);
});
