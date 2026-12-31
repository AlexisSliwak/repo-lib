import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, rm, readFile, readdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {packager} from '@electron/packager';
import {stageDesktop, root, output} from './stage-desktop.mjs';
import {packagedApp, verifyDesktop} from './verify-desktop.mjs';

const platform = process.argv[2] ?? process.platform;
const arch = process.argv[3] ?? process.arch;
if (!['linux', 'darwin', 'win32'].includes(platform) || !['arm64', 'x64'].includes(arch)) {
	throw new Error('Usage: pnpm desktop:package [win32|linux|darwin] [x64|arm64]');
}
const scratch = await mkdtemp(path.join(tmpdir(), 'repo-lib-desktop-package-'));
const stage = path.join(scratch, 'app');
const nativeMac = platform === 'darwin' && process.platform === 'darwin';
const {devDependencies, version} = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
try {
	await stageDesktop(stage);
	let icon;
	if (platform === 'win32') icon = path.join(root, 'desktop/assets/icon.ico');
	if (nativeMac) icon = await macIcon();
	const targets = await packager({
		dir: stage,
		out: path.join(output, 'releases'),
		name: 'Repo Lib',
		appBundleId: 'dev.repo-lib.desktop',
		platform,
		arch,
		electronVersion: devDependencies.electron,
		// Keep native build metadata numeric, retaining the full version in the app.
		buildVersion: version.split('-')[0],
		asar: false,
		prune: false,
		overwrite: true,
		icon,
		// Ad hoc signing seals the bundle without a Developer ID or a provisioning profile.
		osxSign: nativeMac
			? {
					identity: '-',
					identityValidation: false,
					continueOnError: false,
					preAutoEntitlements: false,
					preEmbedProvisioningProfile: false,
					optionsForFile: () => ({timestamp: 'none', hardenedRuntime: false, entitlements: []}),
				}
			: undefined,
	});
	if (targets.length !== 1) throw new Error('Expected a single desktop application.');
	const [target] = targets;
	await verifyDesktop(stage, packagedApp(target, platform));
	// A portable directory may also contain personal files. Refuse to retire
	// anything outside the package inventory. macOS seals its own bundle.
	if (platform !== 'darwin') {
		const files = (await readdir(target, {recursive: true})).map(name => name.split(path.sep).join('/')).sort();
		await writeFile(path.join(target, 'repo-lib-files.json'), JSON.stringify(files), {flag: 'wx'});
	}
	console.log(`Verified desktop application: ${target}`);
} finally {
	await rm(scratch, {recursive: true, force: true});
}

async function macIcon() {
	const iconset = path.join(scratch, 'RepoLib.iconset');
	const icon = path.join(scratch, 'RepoLib.icns');
	await mkdir(iconset);
	for (const size of [16, 32, 128, 256, 512]) {
		for (const scale of [1, 2]) {
			const pixels = String(size * scale);
			const file = path.join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`);
			execFileSync('sips', ['-z', pixels, pixels, path.join(stage, 'desktop/assets/icon.png'), '--out', file]);
		}
	}
	execFileSync('iconutil', ['-c', 'icns', '-o', icon, iconset]);
	return icon;
}
