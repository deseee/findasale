/** The frontend and backend each judge a sign-up's client, so the two copies of the rule must be the same file. */
import fs from 'fs';
import path from 'path';

it('signupClient.ts is identical in the frontend and the backend', () => {
  const packages = path.join(__dirname, '..', '..', '..');
  const read = (pkg: string, dir: string) => fs.readFileSync(path.join(packages, pkg, dir, 'signupClient.ts'), 'utf8').replace(/\r\n/g, '\n');
  expect(read('frontend', 'lib')).toBe(read('backend', path.join('src', 'lib')));
});
