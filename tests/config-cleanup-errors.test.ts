import {readFile, readdir} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {ConfigError, saveConfig} from '../src/core/config.js';
import {createSandbox} from './helpers.js';

const failure = vi.hoisted(() => ({destination: ''}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		rename: async (...args: Parameters<typeof actual.rename>) => {
			if (String(args[1]) === failure.destination) throw new Error('synthetic config replacement blocked');
			return actual.rename(...args);
		},
		rm: async (...args: Parameters<typeof actual.rm>) => {
			if (failure.destination !== '' && String(args[0]).endsWith('.tmp'))
				throw new Error('synthetic staging cleanup blocked');
			return actual.rm(...args);
		},
	};
});
afterEach(() => {
	failure.destination = '';
});

it('keeps the configuration error API while reporting retained staging after replacement and cleanup fail', async () => {
	const sandbox = await createSandbox();
	try {
		const options = {configPath: sandbox.configPath};
		const original = await saveConfig(
			{libraryRoot: sandbox.library, worktreeRoot: sandbox.worktree, projects: []},
			options,
		);
		const bytesBefore = await readFile(sandbox.configPath);
		failure.destination = sandbox.configPath;
		const result: unknown = await saveConfig({...original, projects: ['new']}, options).catch(error => error);
		const retained = (await readdir(path.dirname(sandbox.configPath))).filter(name => name.endsWith('.tmp'));
		expect(result).toBeInstanceOf(ConfigError);
		expect(retained).toHaveLength(1);
		expect((result as Error).message).toContain(path.join(path.dirname(sandbox.configPath), retained[0]!));
		expect((result as Error).message).toContain('synthetic config replacement blocked');
		expect((result as Error).message).toContain('synthetic staging cleanup blocked');
		expect(await readFile(sandbox.configPath)).toEqual(bytesBefore);
		expect(JSON.parse(await readFile(path.join(path.dirname(sandbox.configPath), retained[0]!), 'utf8'))).toEqual({
			...original,
			projects: ['new'],
		});
	} finally {
		failure.destination = '';
		await sandbox.cleanup();
	}
});
