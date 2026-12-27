import {useApp} from 'ink';
import {render as renderInk} from 'ink-testing-library';
import type {ReactElement} from 'react';

// ink-testing-library records frames before Ink's render flush finishes.
// Expose the same barrier as the real terminal for tests that send input.
export function render(element: ReactElement) {
	let app!: ReturnType<typeof useApp>;
	function Root() {
		app = useApp();
		return element;
	}
	return {...renderInk(<Root />), waitUntilRenderFlush: () => app.waitUntilRenderFlush()};
}
