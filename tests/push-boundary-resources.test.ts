import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import {CancelledError} from '../src/core/errors.js';
import {pushWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {registerProjects} from './workflow-fixture.js';

const measured = vi.hoisted(() => ({enabled: false, containment: 0}));
vi.mock('../src/core/path-policy.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../src/core/path-policy.js')>();
	return {
		...actual,
		isPathInside: (...args: Parameters<typeof actual.isPathInside>) => {
			if (measured.enabled) measured.containment++;
			return actual.isPathInside(...args);
		},
	};
});

it('bulk discovery does not compare each new payload with every registered project', async () => {
	const sandbox = await createSandbox();
	try {
		await initRepository(sandbox.worktree);
		// A preassociated remote isolates discovery from local-only approval and
		// its intentionally refreshed boundary snapshot. No network operation runs.
		await git(sandbox.worktree, 'remote', 'add', 'origin', 'https://example.invalid/repo');
		await mkdir(sandbox.library);
		const count = 20;
		for (let index = 0; index < count; index++)
			await writeFile(path.join(sandbox.worktree, `payload-${index}`), 'synthetic');
		await mkdir(path.join(sandbox.worktree, 'child-0'));
		await writeFile(path.join(sandbox.worktree, 'child-0', 'protected'), 'nested payload');
		await mkdir(path.join(sandbox.worktree, 'child-0-other'));
		await writeFile(path.join(sandbox.worktree, 'child-0-other', 'eligible'), 'eligible sibling');
		const counts: number[] = [];
		for (const boundaries of [1, 101]) {
			await registerProjects(sandbox, ['.', ...Array.from({length: boundaries}, (_, index) => `child-${index}`)]);
			const ui = new FakeUi({confirm: [false]});
			measured.containment = 0;
			measured.enabled = true;
			try {
				await expect(pushWorkflow(ui, true, sandbox.options(sandbox.worktree))).rejects.toBeInstanceOf(CancelledError);
			} finally {
				measured.enabled = false;
			}
			counts.push(measured.containment);
			const preview = ui.messages.find(item => item.message.startsWith('New untracked files'))?.message;
			expect(preview).toContain('child-0-other/eligible');
			expect(preview).not.toContain('child-0/protected');
			expect(ui.messages.some(item => item.message.startsWith(`Add ${count + 1} new files`))).toBe(true);
		}
		// Configuration/project mapping still does linear setup. The additional
		// boundaries must not each be inspected again for all 21 additions.
		expect(counts[1]! - counts[0]!).toBeLessThanOrEqual(100 * 3);
		// A subsequent command must prepare a new snapshot from changed registration.
		await registerProjects(sandbox, ['.', 'child-0', 'child-0-other']);
		const ui = new FakeUi({confirm: [false]});
		await expect(pushWorkflow(ui, true, sandbox.options(sandbox.worktree))).rejects.toBeInstanceOf(CancelledError);
		const preview = ui.messages.find(item => item.message.startsWith('New untracked files'))?.message;
		expect(preview).not.toContain('child-0-other/eligible');
		expect(ui.messages.some(item => item.message.startsWith(`Add ${count} new files`))).toBe(true);
	} finally {
		measured.enabled = false;
		await sandbox.cleanup();
	}
});
