import {mkdir, readdir, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {removeTrackedLibraryPaths} from '../src/core/filesystem.js';
import {readText, createSandbox} from './helpers.js';

it.runIf(process.platform === 'win32')(
	'keeps pruning snapshots separate for distinct native directories with equal Unicode lowercase keys',
	async () => {
		await using sandbox = await createSandbox();
		const first = path.join(sandbox.library, 'k');
		const second = path.join(sandbox.library, '\u212a');
		await mkdir(first, {recursive: true});
		await mkdir(second);
		expect((await stat(first, {bigint: true})).ino).not.toBe((await stat(second, {bigint: true})).ino);
		await writeFile(path.join(first, 'first'), 'tracked first');
		await writeFile(path.join(second, 'second'), 'tracked second');
		await writeFile(path.join(second, '.env'), 'preserved synthetic payload');
		const indexed = new Set(['k/first', '\u212a/second', ...Array.from({length: 16}, (_, index) => `absent/${index}`)]);
		const result = await removeTrackedLibraryPaths(sandbox.library, indexed, []);
		expect(result.removed).toEqual(['k/first', '\u212a/second']);
		expect(await readdir(second)).toEqual(['.env']);
		expect(await readText(second, '.env')).toBe('preserved synthetic payload');
	},
);
