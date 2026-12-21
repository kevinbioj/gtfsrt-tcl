import GtfsRealtime from "gtfs-realtime-bindings";

import type { FeedEntity, Realtime } from "./realtime.js";

const { FeedHeader, FeedMessage } = GtfsRealtime.transit_realtime;

/** Un feed prêt à servir : encodé une fois pour toutes, et daté — en secondes epoch — de son assemblage. */
export type Feed = { protobuf: Uint8Array<ArrayBuffer>; json: unknown; timestamp: number };

export const FEED_NAMES = ["trip-updates", "vehicle-positions", "service-alerts"] as const;

/** Un feed par nature d'entité, et celui qui les réunit toutes. */
export type Feeds = Record<"all" | (typeof FEED_NAMES)[number], Feed>;

export function buildFeeds(realtime: Realtime, alerts: readonly FeedEntity[]): Feeds {
	const tripUpdates = Array.from(realtime.tripUpdates, ([id, tripUpdate]) => ({ id, tripUpdate }));
	const vehiclePositions = Array.from(realtime.vehiclePositions, ([id, vehicle]) => ({ id, vehicle }));

	return {
		all: buildFeed([...tripUpdates, ...vehiclePositions, ...alerts]),
		"trip-updates": buildFeed(tripUpdates),
		"vehicle-positions": buildFeed(vehiclePositions),
		"service-alerts": buildFeed(alerts),
	};
}

function buildFeed(entity: readonly FeedEntity[]): Feed {
	const timestamp = Math.floor(Date.now() / 1000);
	const message = FeedMessage.create({
		header: { gtfsRealtimeVersion: "2.0", incrementality: FeedHeader.Incrementality.FULL_DATASET, timestamp },
		entity: [...entity],
	});
	return { protobuf: new Uint8Array(FeedMessage.encode(message).finish()), json: message.toJSON(), timestamp };
}
