/** One photo station scan per visit to the page, and a retry that asks for the location again. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { askLocation, newScanVisit, scanOnce, type ScanCallbacks } from '../photoStationScan';

type Geo = Pick<Geolocation, 'getCurrentPosition'>;
const found: Geo = { getCurrentPosition: (ok) => ok({ coords: { latitude: 42.1, longitude: -85.2 } } as GeolocationPosition) };
const refused: Geo = { getCurrentPosition: (_ok, no) => no?.({ code: 1 } as GeolocationPositionError) };

function recorder() {
  const seen: string[] = [];
  const callbacks: ScanCallbacks = {
    onAsking: () => { seen.push('asking'); },
    onPosition: ({ lat, lng }) => { seen.push(`scan ${lat},${lng}`); },
    onNoLocation: () => { seen.push('no location'); },
  };
  return { seen, callbacks };
}

test('forty runs of the page effect send one scan', () => {
  const { seen, callbacks } = recorder();
  const visit = newScanVisit();
  const started = Array.from({ length: 40 }, () => scanOnce(visit, 's1', found, callbacks));
  assert.deepEqual(seen, ['asking', 'scan 42.1,-85.2']);
  assert.equal(started.filter(Boolean).length, 1);
});

test('no second scan while the first is still waiting for the location', () => {
  const { seen, callbacks } = recorder();
  const visit = newScanVisit();
  const slow: Geo = { getCurrentPosition: () => undefined };
  scanOnce(visit, 's1', slow, callbacks);
  scanOnce(visit, 's1', slow, callbacks);
  assert.deepEqual(seen, ['asking']);
});

test('another sale, or a new visit, scans again', () => {
  const { seen, callbacks } = recorder();
  const visit = newScanVisit();
  assert.equal(scanOnce(visit, 's1', found, callbacks), true);
  assert.equal(scanOnce(visit, 's2', found, callbacks), true);
  assert.equal(scanOnce(newScanVisit(), 's1', found, callbacks), true);
  assert.equal(seen.filter((entry) => entry.startsWith('scan')).length, 3);
});

test('after a refusal the retry asks again and scans', () => {
  const { seen, callbacks } = recorder();
  const visit = newScanVisit();
  scanOnce(visit, 's1', refused, callbacks);
  scanOnce(visit, 's1', refused, callbacks); // the page rendering again is not a retry
  askLocation(found, callbacks);
  assert.deepEqual(seen, ['asking', 'no location', 'asking', 'scan 42.1,-85.2']);
});

test('a browser without location says so', () => {
  const { seen, callbacks } = recorder();
  askLocation(undefined, callbacks);
  assert.deepEqual(seen, ['no location']);
});
