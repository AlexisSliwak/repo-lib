import {execFile} from 'node:child_process';
import {chmod, mkdir, stat} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {expect, it} from 'vitest';
import {initWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, initRepository} from './helpers.js';

const execFileAsync = promisify(execFile);

it.runIf(process.platform === 'win32').each(['empty', 'existing'])(
	'retains the protected ACL of an existing empty library (%s)',
	async mode => {
		await using sandbox = await createSandbox();
		await mkdir(sandbox.library);
		if (mode === 'existing') {
			const project = path.join(sandbox.worktree, 'parent', 'project');
			await initRepository(project, {commit: false});
			await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo');
		}
		const readAcl = '[System.IO.Directory]::GetAccessControl($env:REPO_LIB_TEST_DIRECTORY)';
		const command = `$acl = ${readAcl}; $acl.SetAccessRuleProtection($true, $false); $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($acl.Owner, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'); $acl.AddAccessRule($rule); [System.IO.Directory]::SetAccessControl($env:REPO_LIB_TEST_DIRECTORY, $acl); (${readAcl}).Sddl`;
		const options = {env: {...process.env, REPO_LIB_TEST_DIRECTORY: sandbox.library}, windowsHide: true};
		const before = (
			await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], options)
		).stdout.trim();
		await initWorkflow(new FakeUi({confirm: [true], select: [mode], text: [sandbox.library, sandbox.worktree]}), {
			configPath: sandbox.configPath,
		});
		const after = (
			await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(${readAcl}).Sddl`], options)
		).stdout.trim();
		// Do not expose machine account identifiers when this assertion fails.
		expect(after === before).toBe(true);
		if (mode === 'existing') {
			const marker = path.join(sandbox.library, 'parent', 'project', 'remote-repo.txt');
			const inherited = (
				await execFileAsync(
					'powershell.exe',
					[
						'-NoProfile',
						'-NonInteractive',
						'-Command',
						'([System.IO.File]::GetAccessControl($env:REPO_LIB_TEST_DIRECTORY)).Access.Count',
					],
					{...options, env: {...options.env, REPO_LIB_TEST_DIRECTORY: marker}},
				)
			).stdout.trim();
			expect(inherited).toBe('1');
		}
	},
);

it.runIf(process.platform !== 'win32')('retains existing POSIX permission and set-group-ID bits', async () => {
	await using sandbox = await createSandbox();
	await mkdir(sandbox.library);
	await chmod(sandbox.library, 0o2750);
	const before = (await stat(sandbox.library)).mode & 0o7777;
	expect(before).toBe(0o2750);
	await initWorkflow(new FakeUi({confirm: [true], select: ['empty'], text: [sandbox.library, sandbox.worktree]}), {
		configPath: sandbox.configPath,
	});
	expect((await stat(sandbox.library)).mode & 0o7777).toBe(before);
});

it('preserves the identity of an existing empty library directory', async () => {
	await using sandbox = await createSandbox();
	await mkdir(sandbox.library);
	const before = await stat(sandbox.library, {bigint: true});
	await initWorkflow(new FakeUi({confirm: [true], select: ['empty'], text: [sandbox.library, sandbox.worktree]}), {
		configPath: sandbox.configPath,
	});
	const after = await stat(sandbox.library, {bigint: true});
	expect(after.ino).toBe(before.ino);
	expect(after.dev).toBe(before.dev);
});
