#!/usr/bin/env node
import {readFile} from 'node:fs/promises';
import {HELP_TEXT, parseCliArguments} from './core/cli-args.js';
import {errorMessage} from './core/errors.js';
import type {WorkflowUi} from './core/workflows.js';

async function version(): Promise<string> {
	const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
		version?: unknown;
	};
	return typeof packageJson.version === 'string' ? packageJson.version : 'unknown';
}

async function main(args: readonly string[]): Promise<number> {
	let command;
	try {
		command = parseCliArguments(args);
	} catch (error) {
		process.stderr.write(`repo-lib: ${errorMessage(error)}\n\n${HELP_TEXT}`);
		return 2;
	}

	if (command.name === 'help') {
		process.stdout.write(HELP_TEXT);
		return 0;
	}
	if (command.name === 'whats-new') {
		const build = await version();
		const {highlights} = await import('./core/whats-new.js');
		const channel = build.includes('-nightly-') ? 'Nightly' : 'Stable';
		process.stdout.write(`Repo Lib ${build} · ${channel}\n\n${highlights.map(text => '• ' + text).join('\n')}\n`);
		return 0;
	}
	if (command.name === 'version') {
		process.stdout.write(`${await version()}\n`);
		return 0;
	}

	const workflow = async (ui: WorkflowUi) => {
		const {addWorkflow, initWorkflow, transferWorkflow, listWorkflow, profileWorkflow, pullWorkflow, pushWorkflow} =
			await import('./core/workflows.js');
		switch (command.name) {
			case 'init':
				return initWorkflow(ui);
			case 'export':
			case 'import':
				return transferWorkflow(ui, command.name);
			case 'add':
				return addWorkflow(ui, command.paths);
			case 'push':
				return pushWorkflow(ui, command.all);
			case 'pull':
				return pullWorkflow(ui);
			case 'list':
				return listWorkflow(ui);
			case 'profile':
				return profileWorkflow(ui, command.request);
		}
	};

	const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
	if (command.name === 'list' || (command.name === 'profile' && command.request.action === 'list') || !interactive) {
		const {runLineWorkflow} = await import('./ui/line-workflow.js');
		return runLineWorkflow(workflow, interactive);
	}

	const [{render}, {createElement}, {WorkflowApp}] = await Promise.all([
		import('ink'),
		import('react'),
		import('./ui/workflow-app.js'),
	]);
	const instance = render(createElement(WorkflowApp, {workflow, interactive}), {exitOnCtrlC: false, interactive});
	const result = await instance.waitUntilExit();
	return typeof result === 'number' ? result : 0;
}

process.exitCode = await main(process.argv.slice(2)).catch((error: unknown) => {
	process.stderr.write(`repo-lib: ${errorMessage(error)}\n`);
	return 1;
});
