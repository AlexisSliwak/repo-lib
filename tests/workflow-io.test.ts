import {readFile, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {pullWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

const measured = vi.hoisted(() => ({bytes: 0}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		open: async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			const read = handle.read.bind(handle);
			handle.read = (async (...readArgs: Parameters<typeof read>) => {
				const result = await read(...readArgs);
				measured.bytes += result.bytesRead;
				return result;
			}) as typeof handle.read;
			return handle;
		},
	};
});

afterEach(() => {
	measured.bytes = 0;
});

it.each(['identical', 'different', 'missing'])('pull compares %s payload at most once before restoring', async kind => {
	await using sandbox = await createSandbox();
	const {project, library: stored} = await createProjectPair(sandbox, 'project', {commit: false});
	await registerProjects(sandbox, ['project']);
	const payload = Buffer.alloc(1024 * 1024, 42);
	await writeFile(path.join(stored, 'payload'), payload);
	const destination = path.join(project, 'payload');
	if (kind !== 'missing') {
		const original = Buffer.from(payload);
		if (kind === 'different') original[original.length - 1] = 43;
		await writeFile(destination, original);
	}
	const before = kind === 'missing' ? undefined : await stat(destination);
	const ui = new FakeUi({confirm: [true]});
	const result = await pullWorkflow(ui, sandbox.options(project));
	// Count actual comparison reads, excluding the copy operation itself.
	expect(measured.bytes).toBe(kind === 'missing' ? 0 : 2 * payload.length);
	expect((await readFile(destination)).equals(payload)).toBe(true);
	expect(result.copied).toEqual(kind === 'identical' ? [] : ['payload']);
	expect(ui.reviews).toMatchObject(
		kind === 'identical'
			? []
			: [
					{
						create: kind === 'missing' ? ['payload'] : [],
						replace: kind === 'different' ? ['payload'] : [],
					},
				],
	);
	if (kind === 'identical') expect((await stat(destination)).mtimeMs).toBe(before!.mtimeMs);
});
