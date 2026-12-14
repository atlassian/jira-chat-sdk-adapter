import { ConsoleLogger, type Logger } from "chat";

/**
 * A logger for the root `new Chat({ logger })` configuration. Keeps SDK event
 * messages and levels, and drops their arguments, which can include comment
 * text, authors and errors from application handlers. Child loggers follow
 * the same policy. Use a debug-level sink to see routing decisions.
 */
export function createJiraChatLogger(sink: Logger = new ConsoleLogger("info")): Logger {
	return {
		child: (prefix) => createJiraChatLogger(sink.child(prefix)),
		debug: (message) => sink.debug(message),
		info: (message) => sink.info(message),
		warn: (message) => sink.warn(message),
		error: (message) => sink.error(message),
	};
}
