//! Published feeds, encoded once each time the realtime state changes.

use anyhow::Result;
use axum::body::Bytes;
use prost::Message;

use crate::{
    gtfs_rt::{FeedEntity, FeedHeader, FeedMessage, Incrementality},
    now,
    realtime::Realtime,
};

/// A feed ready to be served.
#[derive(Clone)]
pub struct Feed {
    pub protobuf: Bytes,
    pub json: Bytes,
    /// Unix timestamp, in seconds, at which the feed was built.
    pub timestamp: i64,
}

/// One feed by kind of entity, and one holding them all.
pub struct Feeds {
    pub all: Feed,
    pub trip_updates: Feed,
    pub vehicle_positions: Feed,
    pub service_alerts: Feed,
}

impl Feeds {
    pub fn build(realtime: Realtime, alerts: Vec<FeedEntity>) -> Result<Self> {
        let trip_updates: Vec<_> = realtime
            .trip_updates
            .into_iter()
            .map(|(id, entry)| FeedEntity { id: Some(id), trip_update: Some(entry.value), ..Default::default() })
            .collect();
        let vehicle_positions: Vec<_> = realtime
            .vehicle_positions
            .into_iter()
            .map(|(id, entry)| FeedEntity { id: Some(id), vehicle: Some(entry.value), ..Default::default() })
            .collect();

        let all = [trip_updates.as_slice(), &vehicle_positions, &alerts].concat();
        Ok(Self {
            all: Feed::build(all)?,
            trip_updates: Feed::build(trip_updates)?,
            vehicle_positions: Feed::build(vehicle_positions)?,
            service_alerts: Feed::build(alerts)?,
        })
    }
}

impl Feed {
    fn build(entity: Vec<FeedEntity>) -> Result<Self> {
        let timestamp = now();
        let header = FeedHeader {
            gtfs_realtime_version: Some("2.0".to_owned()),
            incrementality: Some(Incrementality::FullDataset.into()),
            timestamp: Some(timestamp as u64),
        };
        let message = FeedMessage { header: Some(header), entity };
        Ok(Self { protobuf: message.encode_to_vec().into(), json: serde_json::to_vec(&message)?.into(), timestamp })
    }
}
