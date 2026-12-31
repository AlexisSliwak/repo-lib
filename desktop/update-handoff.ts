import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {getConfigPath} from '../src/core/config.js';
import {checkUpdate, type UpdatePlan} from './replacement.js';
import {UpdateError} from './releases.js';

// The worker loads this build's code. On Windows the running executable and
// its DLLs must be unlocked, so use the reverified staged Electron runtime.
export async function handoff(plan: UpdatePlan) {
	const {worker, supportsReceipt} = await checkUpdate(plan);
	const child = fork(fileURLToPath(new URL('./update-worker.js', import.meta.url)), [], {
		execPath: process.platform === 'win32' ? worker : process.execPath,
		execArgv: [],
		cwd: plan.userData,
		env: {...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: undefined, REPO_LIB_CONFIG: getConfigPath()},
		detached: true,
		stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
	});
	const unavailable = new UpdateError(
		'The update could not be prepared. Check available space and permissions, then try again.',
	);
	const cancel = () => {
		if (child.connected) child.disconnect();
	};
	await new Promise<void>((resolve, reject) => {
		const timeout = setTimeout(() => fail(), 180000);
		function fail() {
			clearTimeout(timeout);
			cancel();
			reject(unavailable);
		}
		child.once('error', fail);
		child.once('exit', fail);
		child.once('message', message => {
			clearTimeout(timeout);
			if (message !== 'prepared') return fail();
			child.off('exit', fail);
			resolve();
		});
		child.send(plan);
	});
	child.unref();
	child.channel?.unref();
	return {
		cancel,
		supportsReceipt,
		ready: () => child.connected,
		// Called only during an approved, orderly quit. An IPC disconnect
		// alone (including a crash or a cancelled restart) cannot commit.
		commit() {
			if (child.connected) child.send('apply', cancel);
		},
	};
}
