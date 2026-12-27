import {expect, it} from 'vitest';
import path from 'node:path';
import {linkChange} from '../src/core/linked-files.ts';
import {VaultTree} from '../src/core/vault-tree.ts';
import {vaultId} from '../src/core/vault-keyring.ts';
import {checkProtocol, serialCases} from '../verification/vault-protocol.mjs';

it('matches the linked sync model for every equality pattern of saved, checkout and last matched bytes', () => {
	const identities = ['one', 'two', 'three'];
	for (const saved of identities)
		for (const local of [null, ...identities])
			for (const last of [undefined, ...identities]) {
				const choice = linkChange(saved, local, last);
				if (local === null) expect(choice).toBe('incoming');
				else if (local === saved) expect(choice).toBe(local === last ? undefined : 'match');
				else if (!last) expect(choice).toBe('unknown');
				else if (local !== last && saved !== last) expect(choice).toBe('conflict');
				else expect(choice).toBe(local === last ? 'incoming' : 'local');
				if (choice === 'local') expect(saved).toBe(last);
				if (choice === 'incoming' && local !== null) expect(local).toBe(last);
			}
});

it('checks all schedules in the bounded vault model, including rejected reviews and abandoned transactions', () => {
	const result = checkProtocol();
	expect(result).not.toHaveProperty('error');
	expect(result.events.abort).toBeGreaterThan(0);
	expect(result.events['reject stale']).toBeGreaterThan(0);
	for (const plan of ['write', 'other-path', 'publish', 'join', 'detach', 'cleanup']) {
		expect(result.commits[plan]).toBeGreaterThan(0);
	}
});

it('preserves exactly the live blobs across every three-member layout, actor and operation', async () => {
	const root = path.resolve('synthetic', 'library');
	const file = path.join(root, 'app', 'config');
	const members = [0, 1, 2].map(index => ({worktree: path.resolve('synthetic', 'member' + index), id: vaultId()}));
	const id = vaultId();
	let count = 0;
	for (const {member, plan, approved, before, after} of serialCases()) {
		const bytes = new Map();
		const refs = new Map();
		const store = value => {
			const ref = {id: vaultId(), parts: 1, size: 1};
			bytes.set(ref.id, value);
			refs.set(value, ref);
			return ref;
		};
		// Only chunk storage is substituted. The production parser, reference
		// counts, membership updates and serialization all run for each case.
		const storage = {
			root,
			requireWriter() {},
			async *get(blob) {
				yield Buffer.from(bytes.get(blob.id));
			},
			async put(blocks) {
				const data = [];
				for await (const block of blocks) data.push(block);
				return store(Buffer.concat(data).toString());
			},
			retire(blob) {
				expect(bytes.delete(blob.id)).toBe(true);
			},
		};
		const tree = new VaultTree(storage);
		tree.load(
			members.map((identity, index) => {
				const {value, linked} = before[index];
				const entries = [{path: 'app'}];
				if (value !== null)
					entries.push({
						path: 'app/config',
						blob: refs.get(value) ?? store(value),
						...(linked && {sharedProject: 'app'}),
					});
				return {...identity, entries};
			}),
		);
		const bind = (view, index) => view.bind({id, member: members[index].id}, members[index].worktree);
		bind(tree, member);
		const apply = async () => {
			if (plan === 'write' || plan === 'other-path')
				return tree.write(
					plan === 'write' ? file : file + '.other',
					(async function* () {
						yield Buffer.from('W');
					})(),
					false,
				);
			if (plan === 'cleanup') return tree.remove(file, false);
			tree.share(plan === 'publish' ? 'share' : plan, 'app', file);
		};
		if (approved) await apply();
		else await expect(apply()).rejects.toThrow();
		const copy = new VaultTree(storage);
		copy.load(JSON.parse(JSON.stringify(tree.serialize())));
		for (const [index, expected] of after.entries()) {
			bind(copy, index);
			let value = null;
			if (copy.stat(file)) for await (const block of copy.read(file)) value = block.toString();
			expect({linked: copy.linked(file), value}, JSON.stringify({before, plan, member, index})).toEqual(expected);
		}
		const live = new Set(after.map(slot => slot.value).filter(value => value !== null));
		if (plan === 'other-path') live.add('W');
		expect([...bytes.values()].sort()).toEqual([...live].sort());
		count++;
	}
	expect(count).toBe(990);
});

it.each([
	['separate locks', 'stale approval', 'validate'],
	['unchecked review', 'stale approval', 'begin'],
	['payload only', 'stale approval', 'read other-path'],
	['automatic retry', 'approval rebound', 'retry'],
	['reused seal', 'reused seal', 'commit'],
	['global cleanup', 'wrong visible value', 'read cleanup'],
	['automatic opt-in', 'wrong membership', 'read publish'],
	['early publication', 'uncommitted data visible', 'stage'],
])('finds a counterexample to %s', (fault, error, step) => {
	const witness = checkProtocol({fault});
	expect(witness.error).toBe(error);
	const events = witness.trace.map(entry => entry.slice(entry.indexOf(' ') + 1));
	expect(events).toContain(step);
	if (error === 'stale approval') {
		const beforeFirstCommit = events.slice(0, events.indexOf('commit'));
		expect(events.filter(item => item === 'commit')).toHaveLength(2);
		// Separate locks let both writers validate against the same snapshot.
		// The other faulty variants admit the stale writer after publication.
		expect(beforeFirstCommit.filter(item => item === 'validate')).toHaveLength(fault === 'separate locks' ? 2 : 1);
	}
});
