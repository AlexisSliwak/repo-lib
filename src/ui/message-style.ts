export const messageStyle = {
	info: {icon: '•', color: 'cyan'},
	warning: {icon: '!', color: 'yellow'},
	success: {icon: '✓', color: 'green'},
	error: {icon: '×', color: 'red'},
} as const;

export type MessageKind = keyof typeof messageStyle;
