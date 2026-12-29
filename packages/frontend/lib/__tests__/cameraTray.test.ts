/**
 * cameraTray: Save and the photo count follow the photos that are waiting.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { cameraTray } from '../cameraTray';

test('Save is there exactly while photos are waiting', () => {
  assert.deepEqual(cameraTray(0, 0, 5), { total: 0, canSave: false, full: false });
  assert.deepEqual(cameraTray(2, 0, 5), { total: 2, canSave: true, full: false });
  assert.equal(cameraTray(0, 3, 5).canSave, false, 'photos already on the item need no saving');
});

test('photos already on the item count toward the limit, and a full tray can still be saved', () => {
  assert.deepEqual(cameraTray(2, 3, 5), { total: 5, canSave: true, full: true });
  assert.equal(cameraTray(1, 3, 5).full, false);
});
