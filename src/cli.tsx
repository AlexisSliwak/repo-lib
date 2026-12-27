#!/usr/bin/env node
import {readFile} from 'node:fs/promises';
import {helpText, parseCliArguments} from './core/cli-args.js';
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
		process.stderr.write(`repo-lib: ${errorMessage(error)}\n\n${helpText(args[0])}`);
		return 2;
	}

	if (command.name === 'help') {
		process.stdout.write(helpText(command.topic));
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

	let comparisonExit = 0;
	const workflow = async (ui: WorkflowUi) => {
		const core = await import('./core/workflows.js');
		switch (command.name) {
			case 'init':
				return core.initWorkflow(ui);
			case 'vault':
				return core.vaultWorkflow(ui, command.request);
			case 'workspace':
				return core.workspaceWorkflow(ui, command.request);
			case 'export':
			case 'import':
				return core.transferWorkflow(ui, command.name);
			case 'add':
				return core.addWorkflow(ui, command.paths);
			case 'push':
				return core.pushWorkflow(ui, command.all);
			case 'pull':
				return core.pullWorkflow(ui);
			case 'list':
				return core.listWorkflow(ui);
			case 'status': {
				const {statusReport, showStatus} = await import('./ui/status.js');
				const {rows, profile} = await core.inspectProjectWorkflow(ui, {}, command.full, command.linked);
				const selected = command.changed ? rows.filter(row => row.condition !== 'same') : rows;
				const result = statusReport(selected, profile);
				if (command.check && result.counts.same !== selected.length) comparisonExit = 3;
				if (!command.json) showStatus(ui, result, rows, command.linked);
				return result;
			}
			case 'profile':
				return core.profileWorkflow(ui, command.request);
		}
	};

	const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
	if (
		command.name === 'list' ||
		command.name === 'status' ||
		(command.name === 'vault' && (command.request.action === 'info' || command.request.action === 'verify')) ||
		(command.name === 'profile' && command.request.action === 'list') ||
		(command.name === 'workspace' && command.request.action !== 'add' && command.request.action !== 'rename') ||
		!interactive
	) {
		const {runLineWorkflow} = await import('./ui/line-workflow.js');
		const exitCode = await runLineWorkflow(
			workflow,
			command.name === 'status' && command.json ? 'json' : interactive ? 'color' : 'plain',
		);
		// Output failures and cancellation take precedence over a completed comparison.
		return exitCode || comparisonExit;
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
