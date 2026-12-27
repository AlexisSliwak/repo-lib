import {pathToFileURL} from 'node:url';
import {parentPort} from 'node:worker_threads';

// Execute the real database in another OS process or worker. The parent supplies
// only sealed test records and sends the next command after each reply.
const [modulePath, root] = process.argv.slice(2);
const {VaultDatabase} = await import(pathToFileURL(modulePath).href);
let db;
function shutdown() {
	db?.close();
	process.exit(0);
}
const reply = data => (parentPort ? parentPort.postMessage(data) : process.send(data));
async function command({action, initial, previous, next, extra}) {
	if (action === 'close') return shutdown();
	try {
		switch (action) {
			case 'ready':
				break;
			case 'open':
				db = await VaultDatabase.open(root, initial);
				break;
			case 'readPeer': {
				const peer = await VaultDatabase.open(root);
				const sealed = peer.snapshot;
				peer.close();
				reply({ok: true, sealed});
				return;
			}
			case 'reseal':
				await db.begin();
				await db.publish(next.sealed);
				break;
			case 'stage':
			case 'replace':
				await db.begin();
				db.deleteBlob(previous);
				db.insert(next.blob, 0, next.chunk);
				if (action === 'replace') await db.publish(next.sealed);
				break;
			case 'append':
				for (const [part, bytes] of extra.entries()) db.insert(next.blob, part + 1, bytes);
				break;
			case 'rollback':
				db.rollback();
				break;
			default:
				throw new Error('Unknown vault fixture command');
		}
		reply({ok: true, writing: db?.writing, sealed: db?.snapshot});
	} catch (error) {
		reply({ok: false, writing: db?.writing, message: error.message, code: error.code});
	}
}
if (parentPort) parentPort.on('message', command);
else {
	process.on('disconnect', shutdown);
	process.on('message', command);
}
