// `npm run tauri:build`: builds the installer, signed for in-app updates.
//
// The updater only accepts an installer signed with the private key whose
// public half is in tauri.conf.json (plugins.updater.pubkey). That key lives
// outside the repo, in %USERPROFILE%\.tauri\equilibrium.key (a copy in
// Documents\Equilibrium backups\signing-key). Lost key = installed apps can no
// longer update themselves: they then need one manual install of a version
// built with a new key.
//
// Without the key (another machine), the installer is still built, just not
// signed for updates.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const keyPath = process.env.TAURI_SIGNING_PRIVATE_KEY_PATH || path.join(os.homedir(), '.tauri', 'equilibrium.key');
const env = { ...process.env };
const args = ['tauri', 'build', ...process.argv.slice(2)];

if (fs.existsSync(keyPath)) {
  env.TAURI_SIGNING_PRIVATE_KEY = fs.readFileSync(keyPath, 'utf8').trim();
  env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD || '';
} else {
  console.warn(`[tauri-build] no signing key at ${keyPath}: building without update signatures.`);
  args.push('--config', JSON.stringify({ bundle: { createUpdaterArtifacts: false } }));
}

const r = spawnSync('npx', args, { stdio: 'inherit', env, shell: true });
process.exit(r.status ?? 1);
