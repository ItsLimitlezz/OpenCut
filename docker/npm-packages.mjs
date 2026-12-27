// Writes the package.json and package-lock.json from which the image installs its packages, without what is
// only of interest to people and to `npm run`. package.json lists every test, so it changes with almost every
// commit. With it, each of them would install all packages again, and every server would download them again.
//   node npm-packages.mjs <folder with both files> <folder for the new ones>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [from, to] = process.argv.slice(2);
const read = (name) => JSON.parse(readFileSync(join(from, name), 'utf8'));
const write = (name, value) => writeFileSync(join(to, name), `${JSON.stringify(value, null, 2)}\n`);
// The rest stays, so that nothing that npm heeds gets lost unnoticed.
const IRRELEVANT = ['version', 'description', 'author', 'license', 'main', 'bin', 'desktopName', 'scripts'];
const relevant = (manifest) => Object.fromEntries(Object.entries(manifest).filter(([name]) => !IRRELEVANT.includes(name)));

const { version: _, packages: { '': own, ...packages }, ...lock } = read('package-lock.json');
mkdirSync(to, { recursive: true });
write('package.json', relevant(read('package.json')));
write('package-lock.json', { ...lock, packages: { '': relevant(own), ...packages } });
