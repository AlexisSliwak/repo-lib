import {releaseFiles} from '../../scripts/release-assets.mjs';

export function release(
	nightly,
	version = nightly ? '99.0.0-nightly-202607101030-gdddddddddd' : '99.0.0',
	{platform, arch} = process,
) {
	const files = releaseFiles(version).get(platform + '-' + arch);
	const archive = files.find(file => /\.(?:zip|tar\.gz)$/u.test(file));
	const installers = files.filter(file => /\.(?:deb|rpm|pkg|exe)$/u.test(file));
	return {
		tag_name: 'v' + version,
		target_commitish: 'd'.repeat(40),
		published_at: '2026-07-10T10:30:00Z',
		draft: false,
		prerelease: nightly,
		body: '## What’s New\n\n- Review faster. <img src=x onerror=alert(1)>',
		assets: [archive, 'SHA256SUMS', ...installers].map(name => ({
			name,
			state: 'uploaded',
			size: 100,
			digest: 'sha256:' + 'e'.repeat(64),
			browser_download_url: `https://github.com/AlexisSliwak/repo-lib/releases/download/v${version}/${name}`,
		})),
	};
}
