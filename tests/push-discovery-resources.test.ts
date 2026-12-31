import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {discoverWorkflow, pushWorkflow} from '../src/core/workflows.js';
import {readText, linkDirectory, createSandbox, FakeUi, initRepository} from './helpers.js';
import {registerProjects} from './workflow-fixture.js';

const measured = vi.hoisted(() => ({enabled: false, inspections: 0}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		lstat: (...args: Parameters<typeof actual.lstat>) => {
			if (measured.enabled) measured.inspections++;
			return actual.lstat(...args);
		},
	};
});
afterEach(() => {
	measured.enabled = false;
});

it('discovery inspects known payload within the cost of a refresh', async () => {
	const sandbox = await createSandbox();
	try {
		await initRepository(sandbox.worktree);
		await mkdir(sandbox.library);
		for (let index = 0; index < 128; index++) {
			const name = `payload-${index.toString().padStart(3, '0')}`;
			await writeFile(path.join(sandbox.worktree, name), 'unchanged');
			await writeFile(path.join(sandbox.library, name), 'unchanged');
		}
		await registerProjects(sandbox, ['.']);
		const counts: number[] = [];
		for (const run of [pushWorkflow, discoverWorkflow]) {
			const ui = new FakeUi({confirm: [true]});
			measured.enabled = true;
			measured.inspections = 0;
			const result = await run(ui, sandbox.options(sandbox.worktree));
			counts.push(measured.inspections);
			measured.enabled = false;
			expect(result).toEqual({copied: [], removed: [], skipped: []});
			expect(ui.reviews).toEqual([]);
			expect(ui.messagesOf('prompt:confirm')).toEqual([]);
		}
		// All candidates are already represented. Bulk discovery may add a little
		// fixed work, but should not repeat a second per-file eligibility pass.
		expect(counts[1]!).toBeLessThanOrEqual(counts[0]! * 1.1);
	} finally {
		measured.enabled = false;
		await sandbox.cleanup();
	}
});

it.each(['changed file', 'empty directory', 'junction', 'ignored junction', 'nested project'])(
	'discovery leaves a known copy alone until refresh with a worktree %s',
	async kind => {
		await using sandbox = await createSandbox();
		await initRepository(sandbox.worktree);
		await mkdir(sandbox.library);
		await writeFile(path.join(sandbox.library, 'known'), 'library original');
		await writeFile(path.join(sandbox.worktree, 'new'), 'new payload');
		const source = path.join(sandbox.worktree, 'known');
		const junction = kind === 'junction' || kind === 'ignored junction';
		if (kind === 'ignored junction') {
			const info = path.join(sandbox.worktree, '.git', 'info');
			await mkdir(info, {recursive: true});
			await writeFile(path.join(info, 'exclude'), 'known\n');
		}
		if (kind === 'changed file') await writeFile(source, 'worktree update');
		else if (kind === 'empty directory') await mkdir(source);
		else if (kind === 'nested project') await initRepository(source);
		else {
			const external = path.join(sandbox.root, 'external');
			await mkdir(external);
			await writeFile(path.join(external, 'sentinel'), 'external data');
			await linkDirectory(external, source);
		}
		await registerProjects(sandbox, ['.']);
		const ui = new FakeUi({confirm: [true, true, true]});
		const operation = discoverWorkflow(ui, sandbox.options(sandbox.worktree));
		if (junction && process.platform === 'win32') {
			// Stop before Git can expand the junction or a partial discovery can copy new files.
			await expect(operation).rejects.toThrow(/junctions are not followed/u);
			expect(await readText(sandbox.library, 'known')).toBe('library original');
			expect(await readText(sandbox.root, 'external', 'sentinel')).toBe('external data');
			await expect(readFile(path.join(sandbox.library, 'new'))).rejects.toMatchObject({code: 'ENOENT'});
			expect(ui.messagesOf('success')).toEqual([]);
			return;
		}
		const result = await operation;
		expect(result.copied).toEqual(['new']);
		expect(await readText(sandbox.library, 'known')).toBe('library original');
		expect(await readText(sandbox.library, 'new')).toBe('new payload');
		expect(ui.reviews).toMatchObject([{create: ['new'], replace: [], removeFromLibrary: []}]);
		const refresh = await pushWorkflow(ui, sandbox.options(sandbox.worktree));
		if (kind === 'changed file') {
			expect(refresh.copied).toEqual(['known']);
			expect(ui.reviews[1]).toMatchObject({replace: ['known'], create: []});
			expect(await readText(sandbox.library, 'known')).toBe('worktree update');
		} else {
			expect(refresh.copied).toEqual([]);
			expect(refresh.skipped.some(value => value.startsWith('known'))).toBe(true);
			expect(await readText(sandbox.library, 'known')).toBe('library original');
		}
		if (junction) expect(await readText(sandbox.root, 'external', 'sentinel')).toBe('external data');
	},
);
