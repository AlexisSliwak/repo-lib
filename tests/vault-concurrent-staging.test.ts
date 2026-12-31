import {mkdirSync} from 'node:fs';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {snapshot} from '../src/core/backups.js';
import {loadConfig} from '../src/core/config.js';
import {captureCopyState, filesEqual, maxReviewBytes, walkRegularFiles} from '../src/core/filesystem.js';
import {getUntrackedNonIgnoredFileSet} from '../src/core/git.js';
import {inVault} from '../src/core/vault-context.js';
import {VaultKeyring} from '../src/core/vault-keyring.js';
import {VaultSession} from '../src/core/vault-session.js';
import {
	addWorkflow,
	initWorkflow,
	inspectProjectWorkflow,
	profileWorkflow,
	pushWorkflow,
	vaultWorkflow,
} from '../src/core/workflows.js';
import {createSandbox, FakeUi, initRepository} from './helpers.js';

const hook = vi.hoisted(() => ({
	onOpen: undefined as ((target: string) => Promise<void>) | undefined,
}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		open: async (...args: Parameters<typeof actual.open>) => {
			await hook.onOpen?.(String(args[0]));
			return actual.open(...args);
		},
	};
});
afterEach(() => {
	hook.onOpen = undefined;
});

async function setupEncryptedProject() {
	const box = await createSandbox();
	const project = path.join(box.worktree, 'app');
	await initRepository(project);
	const options = box.options(project);
	const vaultKeys = new VaultKeyring();
	const ui = (text: string[] = []) =>
		Object.assign(new FakeUi({text, confirm: Array<boolean>(50).fill(true)}), {
			vaultKeys,
			secret: async () => 'concurrent-staging-passphrase',
		});
	await initWorkflow(ui([box.library, box.worktree]), options);
	return {box, project, options, ui, vaultKeys};
}

it('stages multi-file encrypted add/push concurrently in review order and rolls back atomically on mid-staging edits', async () => {
	const {box, project, options, ui} = await setupEncryptedProject();
	try {
		const files = Array.from({length: 30}, (_, i) => `secrets/sub-${i % 5}/file-${String(i).padStart(2, '0')}.env`);
		for (const rel of files) {
			const abs = path.join(project, rel);
			await mkdir(path.dirname(abs), {recursive: true});
			await writeFile(abs, `v1=${rel}\n`);
		}
		const added = await addWorkflow(ui(), ['secrets'], options);
		expect(added.copied).toEqual([...files].sort());

		// Update all 30 files and push concurrently.
		for (const rel of files) await writeFile(path.join(project, rel), `v2=${rel}\n`);
		const pushed = await pushWorkflow(ui(), options);
		expect(pushed.copied).toEqual([...files].sort());

		const checked = await inspectProjectWorkflow(ui(), options, true);
		expect(checked.rows.every(row => row.condition === 'same')).toBe(true);

		// Mutate one file mid-staging (after approval) during a second push; the entire transaction must roll back.
		for (const rel of files) await writeFile(path.join(project, rel), `v3=${rel}\n`);
		const victim = path.join(project, files[15]!);
		let approved = false;
		let mutated = false;
		const pushUi = ui();
		const origConfirm = pushUi.reviewSync.bind(pushUi);
		pushUi.reviewSync = async (...args) => {
			const result = await origConfirm(...args);
			approved = true;
			return result;
		};
		hook.onOpen = async target => {
			if (approved && !mutated && target === victim) {
				mutated = true;
				await writeFile(victim, 'tampered-during-staging\n');
			}
		};
		await expect(pushWorkflow(pushUi, options)).rejects.toThrow(/changed/u);
		hook.onOpen = undefined;
		expect(approved).toBe(true);
		expect(mutated).toBe(true);

		// Every saved file in the vault must still hold v2, proving atomic rollback.
		const afterRollback = await inspectProjectWorkflow(ui(), options, true);
		expect(afterRollback.rows).toHaveLength(files.length);
		expect(afterRollback.rows.every(row => row.condition === 'different')).toBe(true);
		for (const rel of files) await writeFile(path.join(project, rel), `v2=${rel}\n`);
		const restoredCheck = await inspectProjectWorkflow(ui(), options, true);
		expect(restoredCheck.rows.every(row => row.condition === 'same')).toBe(true);
	} finally {
		await box.cleanup();
	}
});

it('duplicates multiple encrypted profile overrides concurrently and preserves linked sync rollback', async () => {
	const {box, project, options, ui} = await setupEncryptedProject();
	try {
		const sharedFiles = Array.from({length: 10}, (_, i) => `shared/s-${String(i).padStart(2, '0')}.env`);
		await mkdir(path.join(project, 'shared'), {recursive: true});
		for (const rel of sharedFiles) await writeFile(path.join(project, rel), `base=${rel}\n`);
		await addWorkflow(ui(), ['shared'], options);

		await profileWorkflow(ui(), {action: 'create', name: 'Dev'}, options);
		const files = Array.from({length: 20}, (_, i) => `cfg/item-${String(i).padStart(2, '0')}.env`);
		await mkdir(path.join(project, 'cfg'), {recursive: true});
		for (const rel of files) await writeFile(path.join(project, rel), `dev=${rel}\n`);
		await addWorkflow(ui(), ['cfg'], options);

		await profileWorkflow(ui(), {action: 'duplicate', name: 'Stage'}, options);
		await profileWorkflow(ui(), {action: 'switch', target: 'Stage'}, options);
		const status = await inspectProjectWorkflow(ui(), options, true);
		expect(status.profile.current).toBe('Stage');
		expect(status.profile.overrides).toEqual(files);
		expect(status.rows.every(row => row.condition === 'same')).toBe(true);

		// Test linked sync concurrent outgoing publish and atomic rollback.
		await profileWorkflow(ui(), {action: 'switch', target: 'Shared'}, options);
		for (const rel of sharedFiles) await vaultWorkflow(ui(), {action: 'share', file: rel}, options);

		for (const rel of sharedFiles) await writeFile(path.join(project, rel), `edit1=${rel}\n`);
		await vaultWorkflow(ui(), {action: 'sync', file: ''}, options);
		const synced = await inspectProjectWorkflow(ui(), options, true);
		expect(synced.rows.filter(row => row.linked)).toHaveLength(sharedFiles.length);
		expect(synced.rows.filter(row => row.linked).every(row => row.condition === 'same' && !row.linkChange)).toBe(true);

		// Mid-staging edit (after approval) on one linked file aborts the entire outgoing batch.
		for (const rel of sharedFiles) await writeFile(path.join(project, rel), `edit2=${rel}\n`);
		const linkedVictim = path.join(project, sharedFiles[5]!);
		let syncApproved = false;
		let edited = false;
		const syncUi = ui();
		const origSyncConfirm = syncUi.reviewSync.bind(syncUi);
		syncUi.reviewSync = async (...args) => {
			const result = await origSyncConfirm(...args);
			syncApproved = true;
			return result;
		};
		hook.onOpen = async target => {
			if (syncApproved && !edited && target === linkedVictim) {
				edited = true;
				await writeFile(linkedVictim, 'changed-mid-sync\n');
			}
		};
		await expect(vaultWorkflow(syncUi, {action: 'sync', file: ''}, options)).rejects.toThrow(/changed/u);
		hook.onOpen = undefined;
		expect(syncApproved).toBe(true);
		expect(edited).toBe(true);
		for (const rel of sharedFiles) await writeFile(path.join(project, rel), `edit1=${rel}\n`);
		const stillEdit1 = await inspectProjectWorkflow(ui(), options, true);
		expect(stillEdit1.rows.filter(row => row.linked)).toHaveLength(sharedFiles.length);
		expect(stillEdit1.rows.filter(row => row.linked).every(row => row.condition === 'same' && !row.linkChange)).toBe(
			true,
		);
	} finally {
		await box.cleanup();
	}
});

it('keeps checking the checkout and the physical vault when walking a read-only virtual tree', async () => {
	const {box, project, options, ui} = await setupEncryptedProject();
	try {
		const child = path.join(project, 'settings', 'child');
		await mkdir(child, {recursive: true});
		await writeFile(path.join(child, 'local'), 'stored');
		await addWorkflow(ui(), ['settings'], options);
		const config = await loadConfig(options);
		using session = await VaultSession.open(ui(), config.libraryRoot, [], options, {kind: 'library', config});
		await inVault(session, async () => {
			const saved = path.join(config.libraryRoot, 'app');
			const walk = () => walkRegularFiles(saved, {mirrorRoot: project});
			expect((await walk()).files).toEqual(['settings/child/local']);
			await mkdir(path.join(child, '.git'));
			expect((await walk()).skipped).toContainEqual({relativePath: 'settings/child', reason: 'nested-project'});
			await rm(path.join(child, '.git'), {recursive: true});
			const children = session.tree.children.bind(session.tree);
			const listing = vi.spyOn(session.tree, 'children').mockImplementation(directory => {
				const entries = children(directory);
				if (directory === path.join(saved, 'settings', 'child')) mkdirSync(path.join(config.libraryRoot, '.git'));
				return entries;
			});
			try {
				await expect(walk()).rejects.toThrow(/library folder|Git project|checkout/u);
			} finally {
				listing.mockRestore();
			}
		});
	} finally {
		await box.cleanup();
	}
});

it('detects a deleted native file when compareVaultFiles uses a captured equal-size snapshot', async () => {
	const {box, project, options, ui} = await setupEncryptedProject();
	try {
		const local = path.join(project, 'secret.env');
		await writeFile(local, 'exact-size-bytes');
		await addWorkflow(ui(), ['secret.env'], options);
		const config = await loadConfig(options);
		using session = await VaultSession.open(ui(), config.libraryRoot, [], options, {kind: 'library', config});
		await inVault(session, async () => {
			const saved = path.join(config.libraryRoot, 'app', 'secret.env');
			const state = await captureCopyState(saved, local);
			await rm(local);
			await expect(filesEqual(saved, local, undefined, state)).rejects.toThrow(/changed/u);
		});
	} finally {
		await box.cleanup();
	}
});

it('computes deterministic sliding-window backup snapshots across small and large files and handles multi-batch untracked queries', async () => {
	await using box = await createSandbox();
	const project = path.join(box.worktree, 'app');
	await initRepository(project);
	// Create >32 files spanning the 16-file sliding window plus one >256 KiB file.
	const libraryProject = path.join(box.library, 'app');
	await mkdir(path.join(libraryProject, 'many'), {recursive: true});
	for (let i = 0; i < 40; i++) {
		await writeFile(path.join(libraryProject, 'many', `f-${String(i).padStart(2, '0')}.env`), `val=${i}\n`);
	}
	await writeFile(path.join(libraryProject, 'large.bin'), Buffer.alloc(maxReviewBytes + 4096, 0x5a));
	const config = {
		schemaVersion: 1 as const,
		libraryRoot: box.library,
		worktreeRoot: box.worktree,
		projects: ['app'],
	};
	const first = await snapshot(config);
	const second = await snapshot(config);
	expect(first.entries).toHaveLength(41);
	expect(first.checksum).toBe(second.checksum);
	expect(first.entries.map(e => e.file)).toEqual(first.entries.map(e => e.file).toSorted());

	// Exercise multi-batch concurrent getUntrackedNonIgnoredFileSet (>24 KiB pathspec input).
	await mkdir(path.join(project, 'bulk'), {recursive: true});
	const names: string[] = [];
	for (let i = 0; i < 400; i++) {
		const rel = `bulk/very-long-untracked-filename-segment-${String(i).padStart(4, '0')}.txt`;
		names.push(rel);
		await writeFile(path.join(project, rel), String(i));
	}
	const found = await getUntrackedNonIgnoredFileSet({gitRoot: project}, names);
	expect(found.size).toBe(400);
	for (const rel of names) expect(found.has(rel)).toBe(true);
	expect(await readFile(path.join(project, names[0]!), 'utf8')).toBe('0');
});
