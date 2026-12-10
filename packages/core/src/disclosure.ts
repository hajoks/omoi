import type { Destination } from "./log.ts";
import type { Disclosure, Publisher } from "./ports.ts";

/**
 * A disclosure policy over ordered sensitivity levels. An output goes out only when every
 * label the session has picked up is at or below the destination's level. A label that
 * is not in `levels` blocks everything, and a destination level that is not in `levels`
 * receives only output from sessions that carry no label.
 */
export const clearance = (options: {
	/** From least to most sensitive. */
	levels: readonly string[];
	/** The most sensitive level a destination may receive. */
	of: (destination: Destination) => string;
	/** Text published in place of a blocked output. */
	notice?: (blocked: readonly string[]) => string;
}): Disclosure => {
	const rank = (label: string): number => {
		const index = options.levels.indexOf(label);
		return index === -1 ? Number.POSITIVE_INFINITY : index;
	};
	return ({ destination, labels }) => {
		const level = options.of(destination);
		const allowed = options.levels.indexOf(level);
		const blocked = labels.filter((label) => rank(label) > allowed);
		if (blocked.length === 0) return { allow: true };
		return {
			allow: false,
			reason: `session read ${blocked.join(", ")} data and the destination is cleared for ${level}`,
			...(options.notice ? { notice: options.notice(blocked) } : {}),
		};
	};
};

/** Dispatch on `destination.kind`. */
export const routePublishers =
	(publishers: Record<string, Publisher>): Publisher =>
	(request) => {
		const publisher = publishers[request.destination.kind];
		if (!publisher)
			throw new Error(`no publisher for destination kind ${request.destination.kind}`);
		return publisher(request);
	};
