import {mkdir, readFile, readdir, truncate, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import {loadConfig} from '../src/core/config.js';
import {profileRoot} from '../src/core/profiles.js';
import {profileWorkflow, workspaceWorkflow, type WorkflowOptions} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

vi.mock('ink', () => {
	throw new Error('A status check should never need Ink');
});

// Exercise dispatch and the real workflow without changing the test runner's working directory.
async function status(options: WorkflowOptions, ...flags: string[]) {
	const args = process.argv;
	const code = process.exitCode;
	const out: string[] = [];
	const errors: string[] = [];
	try {
		vi.resetModules();
		const workflows = await import('../src/core/workflows.js');
		const inspect = workflows.inspectProjectWorkflow;
		vi.spyOn(workflows, 'inspectProjectWorkflow').mockImplementation((ui, _opts, full) => inspect(ui, options, full));
		process.argv = ['node', 'repo-lib', 'status', ...flags];
		vi.spyOn(process.stdout, 'write').mockImplementation((value, _encoding, callback) => {
			out.push(String(value));
			callback?.(null);
			return true;
		});
		vi.spyOn(process.stderr, 'write').mockImplementation(value => {
			errors.push(String(value));
			return true;
		});
		await import('../src/cli.js');
		return {code: process.exitCode, stdout: out.join(''), stderr: errors.join('')};
	} finally {
		process.argv = args;
		process.exitCode = code;
		vi.restoreAllMocks();
	}
}

it('reports all conditions from a subdirectory without adopting files, changing the index or revealing contents', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	const child = await createProjectPair(box, 'project/child');
	await registerProjects(box, ['project', 'project/child']);
	const subdirectory = path.join(project, 'subdir');
	await mkdir(subdirectory);
	await writeFile(path.join(child.library, 'child-only'), 'child');
	await writeFile(path.join(project, 'not-saved'), 'new');
	await writeFile(path.join(project, '.gitignore'), '.env\n');
	await writeFile(path.join(library, 'remote-repo.txt'), 'https://example.invalid/repo.git\n');
	for (const file of ['.env', 'blocked', 'gone', 'huge', 'same', 'staged']) {
		await writeFile(path.join(library, file), 'private version');
	}
	await writeFile(path.join(project, '.env'), 'another version');
	await mkdir(path.join(project, 'blocked'));
	await writeFile(path.join(project, 'same'), 'private version');
	await writeFile(path.join(project, 'staged'), 'tracked version');
	await git(project, 'add', '--', 'staged');
	await writeFile(path.join(project, 'huge'), 'private version');
	for (const root of [project, library]) await truncate(path.join(root, 'huge'), 32 * 1024 * 1024 + 1);
	const index = path.join(project, '.git', 'index');
	const before = await readFile(index);
	const options = box.options(subdirectory);
	const text = await status(options);
	expect(text.code).toBe(0);
	expect(text.stderr).toBe('');
	expect(text.stdout).toMatch(/Shared[\s\S]*6 saved files/u);
	for (const name of ['.env', 'blocked', 'gone', 'huge', 'staged']) expect(text.stdout).toContain(JSON.stringify(name));
	expect(text.stdout).toContain('repo-lib status --full');
	expect(text.stdout).not.toMatch(/"same"|not-saved|child-only|example\.invalid|(?:private|another|tracked) version/u);
	expect(text.stdout).not.toContain('\u001B');

	const json = await status(options, '--json');
	expect(json.code).toBe(0);
	expect(json.stderr).toBe('');
	expect(json.stdout.trim().split('\n')).toHaveLength(1);
	expect(JSON.parse(json.stdout)).toEqual({
		profile: 'Shared',
		counts: {same: 1, different: 1, missing: 1, tracked: 1, blocked: 1, unchecked: 1},
		files: [
			{file: '.env', condition: 'different', scope: 'shared'},
			{file: 'blocked', condition: 'blocked', scope: 'shared'},
			{file: 'gone', condition: 'missing', scope: 'shared'},
			{file: 'huge', condition: 'unchecked', scope: 'shared'},
			{file: 'same', condition: 'same', scope: 'shared'},
			{file: 'staged', condition: 'tracked', scope: 'shared'},
		],
	});
	const full = await status(options, '--full', '--json');
	expect(JSON.parse(full.stdout)).toMatchObject({counts: {same: 2, unchecked: 0}});
	expect(await readFile(index)).toEqual(before);
	expect(await readFile(path.join(library, 'staged'), 'utf8')).toBe('private version');
	expect(await readFile(path.join(project, '.env'), 'utf8')).toBe('another version');
	expect(await readdir(library)).not.toContain('not-saved');
	expect(await readdir(project)).not.toContain('gone');
});

it('distinguishes active overrides from inherited files without exposing unrelated profile names or IDs', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const options = box.options(project);
	await writeFile(path.join(library, '.env'), 'shared');
	await writeFile(path.join(library, 'other'), 'inherited');
	const ui = Object.assign(new FakeUi({confirm: [true, true, true, true]}), {reviewSync: async () => true});
	await profileWorkflow(ui, {action: 'create', name: 'Development'}, options);
	await profileWorkflow(ui, {action: 'create', name: 'Hidden'}, options);
	const config = await loadConfig(options);
	const active = config.profiles!.find(profile => profile.active)!;
	await writeFile(path.join(profileRoot(config, active), '.env'), 'override');
	await writeFile(path.join(project, '.env'), 'override');
	const json = await status(options, '--json');
	expect(JSON.parse(json.stdout)).toMatchObject({
		profile: 'Development',
		files: [
			{file: '.env', condition: 'same', scope: 'profile'},
			{file: 'other', condition: 'missing', scope: 'shared'},
		],
	});
	expect(json.stdout).not.toContain(active.id);
	expect(json.stdout).not.toContain('Hidden');
	await writeFile(path.join(project, '.env'), 'changed');
	const result = await status(options);
	expect(result.stdout).toMatch(/Development[\s\S]+\.env[\s\S]+Shared/iu);
	expect(result.stdout).not.toContain('Hidden');
});

it('distinguishes an empty inventory from a matching one and escapes unusual names without corrupting JSON', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const options = box.options(project);
	expect((await status(options)).stdout).toMatch(/No saved files[\s\S]+repo-lib add/u);
	const file = 'first\u202esecond\u2028third';
	await writeFile(path.join(library, file), 'private');
	const text = await status(options);
	expect(text.stdout).not.toContain('\u202e');
	expect(text.stdout).not.toContain('\u2028');
	expect(text.stdout).toMatch(/first.*second.*third/u);
	const json = await status(options, '--json');
	expect(json.stdout).not.toContain('\u202e');
	expect(json.stdout).not.toContain('\u2028');
	expect(JSON.parse(json.stdout)).toMatchObject({files: [{file, condition: 'missing'}]});
	await writeFile(path.join(project, file), 'private');
	expect((await status(options)).stdout).toMatch(/in sync/iu);
});

it('does not register a project on failure and keeps JSON stdout empty', async () => {
	await using box = await createSandbox();
	const {project} = await createProjectPair(box);
	await registerProjects(box, []);
	const before = await readFile(box.configPath);
	const result = await status(box.options(project), '--json');
	expect(result.code).toBe(1);
	expect(result.stdout).toBe('');
	expect(result.stderr).toMatch(/not registered/u);
	expect(await readFile(box.configPath)).toEqual(before);
});

it('checks only the active workspace even when another project has the same relative name', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	await writeFile(path.join(library, 'personal-only'), 'first workspace');
	const otherWorktree = path.join(box.root, 'other worktree');
	const otherLibrary = path.join(box.root, 'other library');
	const otherProject = path.join(otherWorktree, 'project');
	await initRepository(otherProject);
	await workspaceWorkflow(
		new FakeUi({text: [otherLibrary, otherWorktree], select: ['existing'], confirm: [true, true]}),
		{action: 'add', name: 'Second'},
		box,
	);
	await writeFile(path.join(otherLibrary, 'project', 'work-only'), 'second workspace');
	const inactive = await status(box.options(project), '--json');
	expect(inactive).toMatchObject({code: 1, stdout: ''});
	expect(inactive.stderr).toContain('outside the configured worktree');
	const selected = await status(box.options(otherProject), '--json');
	expect(JSON.parse(selected.stdout)).toMatchObject({files: [{file: 'work-only'}]});
	await workspaceWorkflow(new FakeUi(), {action: 'switch', target: 'Default'}, box);
	const previous = await status(box.options(project), '--json');
	expect(JSON.parse(previous.stdout)).toMatchObject({files: [{file: 'personal-only'}]});
});
