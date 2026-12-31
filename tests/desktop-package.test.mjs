import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {packagedApp, verifyDesktop} from '../scripts/verify-desktop.mjs';
import {createSandbox, linkDirectory} from './helpers.js';

it('keeps the development manifest private with no installable executable or publication hook', async () => {
	const project = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
	expect(project.private).toBe(true);
	expect(project).not.toHaveProperty('bin');
	expect(project).not.toHaveProperty('publishConfig');
	expect(project.scripts).not.toHaveProperty('prepack');
});

const manifest = {name: 'synthetic', private: true, main: 'desktop/main.js'};

async function withPackage(check) {
	const {root, cleanup} = await createSandbox();
	const stage = path.join(root, 'stage');
	const app = path.join(root, 'app');
	try {
		for (const directory of [stage, app]) {
			await mkdir(path.join(directory, 'desktop'), {recursive: true});
			await writeFile(path.join(directory, 'desktop/main.js'), 'console.log("synthetic");');
			await writeFile(path.join(directory, 'package.json'), JSON.stringify(manifest, null, 2));
		}
		await check(stage, app);
	} finally {
		await cleanup();
	}
}

it('accepts exact packager output and manifest formatting without the private flag', async () => {
	await withPackage(async (stage, app) => {
		await verifyDesktop(stage, app);
		await writeFile(path.join(app, 'package.json'), JSON.stringify({main: manifest.main, name: manifest.name}));
		await verifyDesktop(stage, app);
	});
});

it.each([
	['new hidden file', app => writeFile(path.join(app, 'desktop/.env'), 'synthetic')],
	['empty directory', app => mkdir(path.join(app, 'extra'))],
	['missing file', app => rm(path.join(app, 'desktop/main.js'))],
	['modified script', app => writeFile(path.join(app, 'desktop/main.js'), 'changed')],
	['unexpected metadata', app => writeFile(path.join(app, 'package.json'), JSON.stringify({...manifest, extra: 1}))],
	[
		'changed privacy flag',
		app => writeFile(path.join(app, 'package.json'), JSON.stringify({...manifest, private: false})),
	],
	[
		'file in place of a directory',
		async app => {
			await rm(path.join(app, 'desktop'), {recursive: true});
			await writeFile(path.join(app, 'desktop'), '');
		},
	],
	[
		'symlink or junction to identical content',
		async (app, stage) => {
			await rm(path.join(app, 'desktop'), {recursive: true});
			await linkDirectory(path.join(stage, 'desktop'), path.join(app, 'desktop'));
		},
	],
])('rejects a desktop package with a %s', async (_label, change) => {
	await withPackage(async (stage, app) => {
		await change(app, stage);
		await expect(verifyDesktop(stage, app)).rejects.toThrow(/desktop package/iu);
	});
});

it('locates unpacked resources for all supported package targets', () => {
	for (const platform of ['linux', 'win32']) {
		expect(packagedApp('build', platform)).toBe(path.join('build', 'resources/app'));
	}
	expect(packagedApp('build', 'darwin')).toBe(path.join('build', 'Repo Lib.app/Contents/Resources/app'));
});
