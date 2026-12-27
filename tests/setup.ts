import {fixtureGitEnvironment} from './helpers.js';

// Protect both fixture creation and production workflows exercised by the suite.
// Individual tests can still inject synthetic Git settings explicitly.
for (const key of Object.keys(process.env)) {
	if (key.toUpperCase() === 'REPO_LIB_KEY_FILE') delete process.env[key];
}
const environment = fixtureGitEnvironment();
for (const key of Object.keys(process.env)) {
	if (key.toUpperCase().startsWith('GIT_')) delete process.env[key];
}
Object.assign(process.env, environment);
