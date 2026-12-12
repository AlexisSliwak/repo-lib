import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {saveConfig} from '../src/core/config.js';
import {addWorkflow, pullWorkflow, pushWorkflow, type WorkflowOptions, type WorkflowUi} from '../src/core/workflows.js';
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
	command: (typeof syncCommands)[number],
	ui: WorkflowUi,
	options: WorkflowOptions,
	paths: readonly string[],
	includeAll = false,
) {
	switch (command) {
		case 'add':
			return addWorkflow(ui, paths, options);
		case 'push':
			return pushWorkflow(ui, includeAll, options);
		case 'pull':
			return pullWorkflow(ui, options);
	}
}
