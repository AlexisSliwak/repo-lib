import {mkdir, mkdtemp, readFile, readdir, rename, unlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {createSandbox, linkDirectory, type Sandbox} from './helpers.js';
import {appPaths, installationStamp} from '../desktop/installer.js';
import {
	checkUpdate,
	discardUpdate,
	isStagedUpdate,
	prepareReplacement,
	updateTarget,
	workspaceSnapshot,
	type UpdatePlan,
} from '../desktop/replacement.js';
import {projectFormat, vaultFormat, workspaceFormat} from '../desktop/releases.js';

const stable = '0.3.0';
const nightly = '0.3.0-nightly-202612260206-g1234567890';
const files = appPaths(process.platform, process.arch);
const binary = files.binary.slice(files.base.length + 1);
const manifest = files.manifest.slice(files.base.length + 1);
const capabilities = {workspaceFormat, vaultFormat, projectFormat} as const;
afterEach(() => vi.unstubAllEnvs());

async function bundle(root: string, version: string, updateProtocol = 1) {
	const pkg = path.join(root, manifest);
	await mkdir(path.join(path.dirname(pkg), 'desktop'), {recursive: true});
	await writeFile(path.join(root, binary), version, {mode: 0o700});
	await writeFile(path.join(path.dirname(pkg), 'desktop', 'main.js'), 'main');
	await writeFile(
		pkg,
		JSON.stringify({name: 'repo-lib-desktop', version, main: 'desktop/main.js', updateProtocol, ...capabilities}),
	);
	const names = (await readdir(root, {recursive: true})).map(name => name.split(path.sep).join('/')).sort();
	await writeFile(path.join(root, 'repo-lib-files.json'), JSON.stringify(names));
}

async function fixture(box: Sandbox, from: string = stable, to: string = nightly, protocol = 1) {
	vi.stubEnv('REPO_LIB_CONFIG', box.configPath);
	const root = path.join(box.root, 'Repo Lib');
	const userData = path.join(box.root, 'Profile');
	await mkdir(userData);
	await bundle(root, from);
	const directory = await mkdtemp(path.join(userData, 'Repo Lib ' + to + '-'));
	const staged = path.join(directory, files.base);
	await bundle(staged, to, protocol);
	const app = {version: from, executable: path.join(root, binary), userData};
	const {roots, stamp} = await workspaceSnapshot(null);
	const target = await updateTarget(app, roots);
	const receipt = {
		version: to,
		directory,
		stamp: await installationStamp(staged),
		target: target.stamp,
		...capabilities,
	};
	const plan: UpdatePlan = {...app, receipt, workspace: stamp, customProfile: true};
	const original = () => readFile(app.executable, 'utf8');
	const scratch = async () => (await readdir(box.root)).filter(name => name.startsWith('.repo-lib-update-'));
	return {root, staged, plan, receipt, original, scratch, roots};
}

// The Mac packaging job exercises the same scenarios with a sealed app bundle.
const native = it.runIf(process.platform === 'linux' || process.platform === 'win32');

native.each([
	[stable, nightly],
	[nightly, stable],
])('replaces %s with %s at the same path and retains the backup through startup', async (from, to) => {
	await using box = await createSandbox();
	const {plan, receipt, original, scratch, roots} = await fixture(box, from, to);
	const state = path.join(plan.userData, 'preferences');
	await writeFile(state, 'preserve');
	const ready = await prepareReplacement(plan);
	expect(await original()).toBe(from);
	await expect(
		ready.apply(async recovery => {
			expect(recovery).toBe(false);
			expect(await original()).toBe(to);
			const [hold] = await scratch();
			expect(await readFile(path.join(box.root, hold!, 'previous', binary), 'utf8')).toBe(from);
			return 'ready';
		}),
	).resolves.toBe('ready');
	expect(await scratch()).toEqual([]);
	await discardUpdate(plan, receipt, roots);
	expect(await readdir(plan.userData)).toEqual(['preferences']);
	expect(await readFile(state, 'utf8')).toBe('preserve');
	expect(await original()).toBe(to);
});

native('rolls back the original executable on startup failure without touching staged bytes or user data', async () => {
	await using box = await createSandbox();
	const {plan, original, staged, scratch} = await fixture(box);
	const ready = await prepareReplacement(plan);
	await expect(
		ready.apply(async () => {
			expect(await original()).toBe(nightly);
			throw new Error('startup failed');
		}),
	).rejects.toThrow('startup failed');
	expect(await original()).toBe(stable);
	const reopen = vi.fn(async () => 'ready' as const);
	await ready.recover(reopen);
	expect(reopen).toHaveBeenCalledWith(true);
	await ready.cancel();
	expect(await scratch()).toEqual([]);
	expect(await readFile(path.join(staged, binary), 'utf8')).toBe(nightly);
});

native('keeps a recovery copy while startup remains unconfirmed', async () => {
	await using box = await createSandbox();
	const {plan, original, scratch} = await fixture(box);
	const ready = await prepareReplacement(plan);
	await expect(ready.apply(async () => 'pending')).resolves.toBe('pending');
	expect(await original()).toBe(nightly);
	const [hold] = await scratch();
	expect(await readFile(path.join(box.root, hold!, 'previous', binary), 'utf8')).toBe(stable);
});

native('clears the new receipt before switching into a legacy build that cannot read it', async () => {
	await using box = await createSandbox();
	const {plan} = await fixture(box, nightly, stable, 0);
	await expect(checkUpdate(plan)).resolves.toMatchObject({supportsReceipt: false});
});

native('cancels a prepared restart without replacing the running app', async () => {
	await using box = await createSandbox();
	const {plan, original, scratch} = await fixture(box);
	await (await prepareReplacement(plan)).cancel();
	expect(await scratch()).toEqual([]);
	expect(await original()).toBe(stable);
	await expect(checkUpdate(plan)).resolves.toMatchObject({target: {stamp: plan.receipt.target}, supportsReceipt: true});
});

native.each(['staged', 'target', 'workspace', 'copy'] as const)(
	'rejects changed %s data between handoff and exit',
	async kind => {
		await using box = await createSandbox();
		const {plan, staged, original, scratch} = await fixture(box);
		const ready = await prepareReplacement(plan);
		const launch = vi.fn(async () => 'ready' as const);
		if (kind === 'staged') await writeFile(path.join(staged, binary), 'tampered');
		if (kind === 'target') await writeFile(plan.executable, 'outside change');
		if (kind === 'workspace') {
			await mkdir(path.dirname(box.configPath));
			await writeFile(box.configPath, '{invalid');
		}
		if (kind === 'copy') {
			const [hold] = await scratch();
			await writeFile(path.join(box.root, hold!, files.base, binary), 'tampered');
		}
		await expect(ready.apply(launch)).rejects.toThrow();
		expect(launch).not.toHaveBeenCalled();
		if (kind === 'target') await expect(ready.recover(launch)).rejects.toThrow();
		if (kind === 'copy') await expect(ready.cancel()).rejects.toThrow();
		expect(launch).not.toHaveBeenCalled();
		expect(await original()).toBe(kind === 'target' ? 'outside change' : stable);
	},
);

native(
	'never treats an old user-chosen installation, unbound receipt or different running copy as an update',
	async () => {
		await using box = await createSandbox();
		const {plan, receipt, roots, original} = await fixture(box);
		const legacy = {...receipt, directory: path.join(box.root, path.basename(receipt.directory))};
		expect(isStagedUpdate(legacy, plan.userData)).toBe(false);
		await expect(checkUpdate({...plan, receipt: legacy})).rejects.toThrow();
		await expect(discardUpdate(plan, legacy, roots)).rejects.toThrow();
		const {target, ...unbound} = receipt;
		expect(target).toBeTruthy();
		expect(isStagedUpdate(unbound, plan.userData)).toBe(false);
		await expect(checkUpdate({...plan, receipt: {...receipt, target: 'f'.repeat(64)}})).rejects.toThrow();
		await expect(checkUpdate({...plan, receipt: {...receipt, packageDigest: 'f'.repeat(64)}})).rejects.toThrow();
		expect(await original()).toBe(stable);
	},
);

native('refuses unowned files, profile overlap, nested or archived roots and redirected stages', async () => {
	await using box = await createSandbox();
	const {root, staged, plan, receipt, roots, original} = await fixture(box);
	for (const reserved of [root, path.dirname(root), path.join(root, 'archive')])
		await expect(updateTarget(plan, [...roots, reserved])).rejects.toThrow();
	await expect(updateTarget({...plan, userData: path.join(root, 'profile')}, roots)).rejects.toThrow();
	const privateFile = path.join(root, 'resources', 'personal');
	await writeFile(privateFile, 'not part of the app');
	await expect(updateTarget(plan, roots)).rejects.toThrow(/personal files/);
	expect(await readFile(privateFile, 'utf8')).toBe('not part of the app');
	await unlink(privateFile);
	await expect(discardUpdate(plan, receipt, [...roots, path.join(staged, 'archive')])).rejects.toThrow();
	await rename(staged, staged + '-saved');
	await linkDirectory(staged + '-saved', staged);
	await expect(discardUpdate(plan, receipt, roots)).rejects.toThrow();
	expect(await readFile(path.join(staged + '-saved', binary), 'utf8')).toBe(nightly);
	expect(await original()).toBe(stable);
});
