import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {prepareReplacement, type Start, type UpdatePlan} from './replacement.js';

async function waitForExit(pid: number) {
	for (let attempt = 0; attempt < 300; attempt++) {
		try {
			process.kill(pid, 0);
		} catch (error) {
			if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return true;
			return false;
		}
		await delay(100);
	}
	return false;
}

function relaunch(plan: UpdatePlan): Start {
	return recovery =>
		new Promise((resolve, reject) => {
			// Never replay the original command line (including uninstall or task flags).
			const args = [recovery ? '--update-failed' : '--update-restart'];
			if (plan.customProfile) args.push('--user-data-dir=' + plan.userData);
			const child = spawn(plan.executable, args, {
				cwd: plan.userData,
				env: {...process.env, ELECTRON_RUN_AS_NODE: undefined, NODE_OPTIONS: undefined},
				detached: true,
				stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
			});
			const finish = (result?: 'pending' | 'ready') => {
				clearTimeout(timer);
				if (child.connected) child.disconnect();
				child.unref();
				if (result) resolve(result);
				else reject(new Error('Repo Lib could not start.'));
			};
			const timer = setTimeout(() => finish('pending'), 30000);
			child.once('error', () => finish());
			child.once('exit', () => finish());
			child.once('message', message => {
				if (message === 'repo-lib-ready') finish('ready');
			});
		});
}

async function run(plan: UpdatePlan) {
	const parent = process.ppid;
	const replacement = await prepareReplacement(plan);
	let approved = false;
	await new Promise<void>(resolve => {
		if (!process.connected) return resolve();
		process.once('disconnect', resolve);
		process.once('message', message => {
			approved = message === 'apply';
		});
		process.send?.('prepared');
	});
	if (!approved || !(await waitForExit(parent))) {
		await replacement.cancel();
		return;
	}
	const start = relaunch(plan);
	try {
		await replacement.apply(start);
	} catch {
		await replacement.cancel().catch(() => {});
		await replacement.recover(start);
	}
}

// This is a fork-only entry point. No command-line, URL or renderer input
// can specify a target or authorize a replacement.
if (process.send)
	process.once('message', (plan: UpdatePlan) => {
		void run(plan).catch(() => {
			if (process.connected) process.disconnect();
			process.exitCode = 1;
		});
	});
