import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {removeTrackedLibraryPaths} from '../src/core/filesystem.js';
import {inVault} from '../src/core/vault-context.js';
import type {VaultSession} from '../src/core/vault-session.js';
import {VaultTree} from '../src/core/vault-tree.js';
import {createSandbox, readText} from './helpers.js';

const measured = vi.hoisted(() => ({paths: [] as string[]}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			measured.paths.push(String(args[0]));
			return actual.lstat(...args);
		},
	};
});
afterEach(() => {
	measured.paths = [];
});

const absent = Array.from({length: 500}, (_, index) => `src/module-${index}.ts`);

it('decides ordinary absent siblings from one directory listing', async () => {
	await using box = await createSandbox();
	await mkdir(path.join(box.library, 'src'), {recursive: true});
	await writeFile(path.join(box.library, 'src', 'private.env'), 'keep');
	await writeFile(path.join(box.library, 'src', 'old.ts'), 'remove');
	measured.paths = [];
	const result = await removeTrackedLibraryPaths(box.library, new Set([...absent, 'src/old.ts']), [], box.worktree);
	expect(result).toEqual({removed: ['src/old.ts'], skipped: []});
	expect(measured.paths.some(file => path.basename(file).startsWith('module-'))).toBe(false);
	expect(measured.paths.length).toBeLessThan(150);
	expect(await readText(box.library, 'src', 'private.env')).toBe('keep');
});

it.each(['short~1.ts', 'trailing.', 'trailing ', 'résumé.ts', 'control\u0001'])(
	'asks the filesystem about %j, whose native spelling can differ',
	async name => {
		await using box = await createSandbox();
		await mkdir(box.library);
		await writeFile(path.join(box.library, 'private.env'), 'keep');
		measured.paths = [];
		// Some volumes refuse such a name. Any answer must come from a live lookup.
		await removeTrackedLibraryPaths(box.library, new Set([name]), []).catch(() => {});
		expect(measured.paths).toContain(path.join(box.library, name));
	},
);

it('asks the filesystem when an existing name needs native Unicode rules', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	// Some volumes fold the Kelvin sign to an ASCII letter.
	await writeFile(path.join(box.library, '\u212Aey'), 'keep');
	measured.paths = [];
	await removeTrackedLibraryPaths(box.library, new Set(['other']), []);
	expect(measured.paths).toContain(path.join(box.library, 'other'));
});

it.runIf(process.platform !== 'win32')('asks the filesystem about a different ASCII case', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	await writeFile(path.join(box.library, 'README'), 'keep');
	measured.paths = [];
	await removeTrackedLibraryPaths(box.library, new Set(['readme']), []).catch(() => {});
	expect(measured.paths).toContain(path.join(box.library, 'readme'));
});

it('removes in UTF-8 order and reports skipped paths deterministically for an unordered index', async () => {
	await using box = await createSandbox();
	const names = ['b', 'a', 'c/z', 'c/y'];
	await mkdir(path.join(box.library, 'c'), {recursive: true});
	for (const name of names) await writeFile(path.join(box.library, name), 'remove');
	const excluded = ['y-child', 'x-child'].map(name => path.join(box.library, name));
	const index = new Set(['y-child/file', ...names, 'x-child/file']);
	expect(await removeTrackedLibraryPaths(box.library, index, excluded)).toEqual({
		removed: ['a', 'b', 'c/y', 'c/z'],
		skipped: ['x-child/file', 'y-child/file'].map(relativePath => ({relativePath, reason: 'nested-project'})),
	});
});

it('looks up encrypted names in the manifest without walking the physical library for each', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	let blob = 0;
	const retired: string[] = [];
	const tree = new VaultTree({
		root: box.library,
		requireWriter() {},
		async *get() {},
		put: async () => ({id: (++blob).toString(16).padStart(32, '0'), size: 1, parts: 1}),
		retire: ({id}) => retired.push(id),
	});
	tree.enroll(box.worktree);
	async function* bytes() {
		yield Buffer.from('x');
	}
	tree.mkdir(path.join(box.library, 'src'), true);
	await tree.write(path.join(box.library, 'src', 'old.ts'), bytes(), true);
	await tree.write(path.join(box.library, 'src', 'private.env'), bytes(), true);
	// Encrypted names have no short or trailing-dot aliases, so these are cheap too.
	const index = new Set([...absent, 'src/old.ts', 'src/OLD~1.TS', 'src/résumé']);
	measured.paths = [];
	const session = {root: box.library, tree} as unknown as VaultSession;
	const result = await inVault(session, () => removeTrackedLibraryPaths(box.library, index, []));
	expect(result).toEqual({removed: ['src/old.ts'], skipped: []});
	expect(retired).toEqual(['1'.padStart(32, '0')]);
	expect(tree.stat(path.join(box.library, 'src', 'private.env'))).toBeDefined();
	expect(measured.paths.length).toBeLessThan(150);
});
