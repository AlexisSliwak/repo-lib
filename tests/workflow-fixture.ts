import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {saveConfig} from '../src/core/config.js';
import {
	addWorkflow,
	discoverWorkflow,
	inspectProjectWorkflow,
	pullWorkflow,
	pushWorkflow,
	type WorkflowOptions,
	type WorkflowUi,
} from '../src/core/workflows.js';
import {initRepository, type Sandbox} from './helpers.js';

export function registerProjects(sandbox: Sandbox, projects: string[]) {
	return saveConfig({libraryRoot: sandbox.library, worktreeRoot: sandbox.worktree, projects}, sandbox);
}

export async function createProjectPair(sandbox: Sandbox, name = 'project', options?: {commit?: boolean}) {
	const project = path.join(sandbox.worktree, name);
	const library = path.join(sandbox.library, name);
	await initRepository(project, options);
	await mkdir(library, {recursive: true});
	return {project, library};
}

export const syncCommands = ['add', 'push', 'pull'] as const;

export function runSync(
	command: (typeof syncCommands)[number] | 'discover',
	ui: WorkflowUi,
	options: WorkflowOptions,
	paths: readonly string[],
) {
	switch (command) {
		case 'discover':
			return discoverWorkflow(ui, options);
		case 'add':
			return addWorkflow(ui, paths, options);
		case 'push':
			return pushWorkflow(ui, options);
		case 'pull':
			return pullWorkflow(ui, options);
	}
}

export async function savedFiles(ui: WorkflowUi, options: WorkflowOptions) {
	return (await inspectProjectWorkflow(ui, options)).rows.map(row => row.file);
}
