// `npm run release`: publishes the installer just built by `npm run tauri:build`
// as a GitHub release. Installed apps read latest.json from the newest
// release, see the new version and offer it (UpdateBanner).
//
//   npm run release                 notes = "Equilibrium x.y.z"
//   npm run release -- "What's new"
//
// Needs: the GitHub CLI logged in, and the commit pushed (the release's tag
// points at it).
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO = 'Seb77570/Equilibrium';
const root = path.resolve(__dirname, '..');
const conf = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
const version = conf.version;
const tag = `v${version}`;
const setupName = `Equilibrium_${version}_x64-setup.exe`;
const setup = path.join('C:\\tmp\\tauri-equilibrium-target', 'release', 'bundle', 'nsis', setupName);
const sig = `${setup}.sig`;

const fail = (msg) => {
  console.error(`[release] ${msg}`);
  process.exit(1);
};
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();

if (!fs.existsSync(setup)) fail(`no installer for ${version} (${setup}). Run npm run tauri:build first.`);
if (!fs.existsSync(sig)) fail(`the installer is not signed (${sig} missing): is the signing key in place?`);

git('fetch', '-q', 'origin', 'main');
const head = git('rev-parse', 'HEAD');
if (head !== git('rev-parse', 'origin/main')) fail('this commit is not on GitHub yet: commit and push first.');
if (git('status', '--porcelain', '--', 'src', 'src-tauri', 'package.json')) {
  fail('uncommitted changes in the app: the release would not match its tag. Commit and push first.');
}

const notes = process.argv[2] || `Equilibrium ${version}`;
const latest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    'windows-x86_64': {
      signature: fs.readFileSync(sig, 'utf8').trim(),
      url: `https://github.com/${REPO}/releases/download/${tag}/${setupName}`,
    },
  },
};
const latestPath = path.join(path.dirname(setup), 'latest.json');
fs.writeFileSync(latestPath, JSON.stringify(latest, null, 2));

execFileSync(
  'gh',
  ['release', 'create', tag, setup, latestPath, '--repo', REPO, '--target', head, '--title', `Equilibrium ${version}`, '--notes', notes],
  { stdio: 'inherit', cwd: root }
);
console.log(`[release] ${tag} published. Installed apps will offer it within a few hours (or at their next start).`);
