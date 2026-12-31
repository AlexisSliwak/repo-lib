import path from 'node:path';
import {pathToFileURL} from 'node:url';

// The existing desktop updater downloads the portable files by exact name.
// Only link installers in the human-facing download table.
const platforms = [
	{platform: 'win32', system: 'windows', archive: 'zip', installers: [['Windows', 'exe']]},
	{platform: 'darwin', system: 'macos', archive: 'zip', installers: [['macOS', 'pkg']]},
	{
		platform: 'linux',
		system: 'linux',
		archive: 'tar.gz',
		installers: [
			['Debian / Ubuntu', 'deb'],
			['Fedora', 'rpm'],
		],
	},
];
const architectures = ['x64', 'arm64'];
const cli = version => `repo-lib-${version}-cli.tgz`;
const asset = (version, system, arch, extension) => `repo-lib-${version}-${system}-${arch}.${extension}`;

export function releaseFiles(version) {
	const builds = new Map();
	for (const {platform, system, archive, installers} of platforms) {
		for (const arch of architectures) {
			const files = installers.map(([, extension]) => asset(version, system, arch, extension));
			files.push(asset(version, system, arch, archive));
			if (platform === 'linux' && arch === 'x64') files.push(cli(version));
			builds.set(`${platform}-${arch}`, files);
		}
	}
	return builds;
}

export function downloadNotes(site, version) {
	const base = `${site}/releases/download/v${version}`;
	const rows = platforms.flatMap(({system, installers}) =>
		installers.map(([label, extension]) => {
			const links = architectures.map(arch => {
				const device = arch === 'x64' ? 'x64' : 'ARM64';
				return `[${device} (.${extension})](${base}/${asset(version, system, arch, extension)})`;
			});
			return `| ${label} | ${links.join(' | ')} |`;
		}),
	);
	return [
		'<!-- repo-lib-workspaces-1 -->',
		'<!-- repo-lib-vaults-1 -->',
		'<!-- repo-lib-projects-3 -->',
		'## Desktop installers',
		'',
		'For first installs and recovery, use the installer for your system. Git must be on your PATH.',
		'',
		'| System | Intel / AMD | Arm / Apple silicon |',
		'| --- | --- | --- |',
		...rows,
		'',
		`Verify the installer against [SHA-256 checksums](${base}/SHA256SUMS) before opening it.`,
		'Windows and macOS installers are unsigned. The Mac app is ad hoc signed and has no notarization.',
		'The ZIP and tar.gz assets are for portable use and in-app updates.',
		'',
		`[Setup and usage](${site}/blob/v${version}/README.md#desktop-app) · [CLI tarball](${base}/${cli(version)})`,
	].join('\n');
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
	console.log(downloadNotes(`${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}`, process.argv[2]));
}
