import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {pullWorkflow, pushWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

const special = vi.hoisted(() => ({path: '', removed: false}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			const entries = await actual.readdir(...args);
			// Directory enumeration and lstat must agree on the modeled device.
			if (special.path && args[1]?.withFileTypes && String(args[0]) === path.dirname(special.path)) {
				const entry = entries.find(candidate => candidate.name.toString() === path.basename(special.path));
				if (entry) entry.isFile = () => false;
			}
			return entries;
		},
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			const value = await actual.lstat(...args);
			return String(args[0]) === special.path
				? {...value, isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false}
				: value;
		},
		rm: async (...args: Parameters<typeof actual.rm>) => {
			if (String(args[0]) === special.path) special.removed = true;
			await actual.rm(...args);
		},
	};
});

afterEach(() => {
	special.path = '';
	special.removed = false;
});

it.each(['push', 'pull'].flatMap(command => ['entry', 'directory'].map(shape => ({command, shape}))))(
	'$command preserves a special library $shape even if its name is indexed',
	async ({command, shape}) => {
		const sandbox = await createSandbox();
		try {
			const {project, library} = await createProjectPair(sandbox, 'project', {commit: false});
			await registerProjects(sandbox, ['project']);
			const sentinel = path.join(library, 'tracked.txt', ...(shape === 'directory' ? ['device'] : []));
			await mkdir(path.dirname(sentinel), {recursive: true});
			await writeFile(sentinel, 'special entry sentinel');
			// Model a FIFO/device using metadata, without opening a blocking stream.
			special.path = sentinel;
			const ui = new FakeUi({confirm: [true]});
			const options = sandbox.options(project);
			const result = command === 'push' ? await pushWorkflow(ui, false, options) : await pullWorkflow(ui, options);
			expect(special.removed).toBe(false);
			expect(result.removed).toEqual([]);
			expect(result.skipped).toContain('tracked.txt (special)');
			expect(await readFile(sentinel, 'utf8')).toBe('special entry sentinel');
			expect(ui.messages.some(item => item.message.includes('tracked.txt (special)'))).toBe(true);
		} finally {
			special.path = '';
			await sandbox.cleanup();
		}
	},
);
