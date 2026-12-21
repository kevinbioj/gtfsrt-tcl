//! Realtime state: trip updates and vehicle positions by entity id, each with its expiry.

use std::collections::HashSet;

use indexmap::{IndexMap, map::Entry};

use crate::gtfs_rt::{TripUpdate, VehicleDescriptor, VehiclePosition};

/// Seconds during which what the source no longer refreshes is still published.
pub const RETENTION: i64 = 10 * 60;

#[derive(Clone)]
pub struct Expiring<T> {
    pub value: T,
    /// Unix timestamp, in seconds, after which the value is no longer published.
    pub expires_at: i64,
}

pub type Entities<T> = IndexMap<String, Expiring<T>>;

#[derive(Clone, Default)]
pub struct Realtime {
    pub trip_updates: Entities<TripUpdate>,
    pub vehicle_positions: Entities<VehiclePosition>,
}

impl Realtime {
    pub fn drop_expired(&mut self, now: i64) {
        self.trip_updates.retain(|_, entry| entry.expires_at >= now);
        self.vehicle_positions.retain(|_, entry| entry.expires_at >= now);
    }

    /// Adds the entities of `other`; the most recent wins when both hold the same one.
    pub fn merge_latest(&mut self, other: &Self) {
        for (id, entry) in &other.trip_updates {
            keep_latest(&mut self.trip_updates, id.clone(), entry.clone());
        }
        for (id, entry) in &other.vehicle_positions {
            keep_latest(&mut self.vehicle_positions, id.clone(), entry.clone());
        }
    }

    /// Adds the entities of `priority`, which wins over any trip and vehicle that both hold.
    pub fn overlay(&mut self, priority: Self) {
        // By trip id rather than entity id: only some sources include the service day in the latter
        let claimed: HashSet<_> = priority.trip_updates.values().map(|entry| trip_id(&entry.value)).collect();
        self.trip_updates.retain(|_, entry| !claimed.contains(&trip_id(&entry.value)));
        drop(claimed);
        self.trip_updates.extend(priority.trip_updates);
        self.vehicle_positions.extend(priority.vehicle_positions);
    }
}

fn trip_id(update: &TripUpdate) -> Option<&str> {
    update.trip.as_ref()?.trip_id.as_deref()
}

pub trait Timestamped {
    fn timestamp(&self) -> u64;
}

impl Timestamped for TripUpdate {
    fn timestamp(&self) -> u64 {
        self.timestamp.unwrap_or(0)
    }
}

impl Timestamped for VehiclePosition {
    fn timestamp(&self) -> u64 {
        self.timestamp.unwrap_or(0)
    }
}

/// Stores the entry under `id`, unless one at least as recent is already there.
pub fn keep_latest<T: Timestamped>(entities: &mut Entities<T>, id: String, entry: Expiring<T>) {
    match entities.entry(id) {
        Entry::Vacant(vacant) => {
            vacant.insert(entry);
        }
        Entry::Occupied(mut occupied) => {
            if entry.value.timestamp() > occupied.get().value.timestamp() {
                occupied.insert(entry);
            }
        }
    }
}

/// Entity id of a trip. It includes the service day when the source tells it: a trip of the day before ending after
/// midnight would otherwise overwrite the one of the current day.
pub fn trip_entity_id(trip_id: &str, date: Option<&str>) -> String {
    match date {
        Some(date) => format!("ET:{trip_id}:{date}"),
        None => format!("ET:{trip_id}"),
    }
}

pub fn vehicle_entity_id(vehicle_id: &str) -> String {
    format!("VM:{vehicle_id}")
}

pub fn alert_entity_id(alert_number: &str) -> String {
    format!("SA:{alert_number}")
}

/// Id of a vehicle, after the operator running it and its fleet number: "KEOLIS_LYON:3210".
pub fn vehicle_id(operator: &str, number: &str) -> String {
    format!("{operator}:{number}")
}

pub fn vehicle_descriptor(id: String) -> VehicleDescriptor {
    VehicleDescriptor { label: Some(id.clone()), id: Some(id), license_plate: None }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gtfs_rt::TripDescriptor;

    fn update(trip_id: &str, timestamp: u64, expires_at: i64) -> Expiring<TripUpdate> {
        let trip = TripDescriptor { trip_id: Some(trip_id.into()), ..Default::default() };
        Expiring {
            value: TripUpdate { trip: Some(trip), timestamp: Some(timestamp), ..Default::default() },
            expires_at,
        }
    }

    fn realtime(updates: &[(&str, Expiring<TripUpdate>)]) -> Realtime {
        let trip_updates = updates.iter().map(|(id, entry)| ((*id).to_owned(), entry.clone())).collect();
        Realtime { trip_updates, ..Default::default() }
    }

    #[test]
    fn overlay_replaces_trips_whatever_their_entity_id() {
        let mut base = realtime(&[("ET:A", update("A", 9, 0)), ("ET:B", update("B", 9, 0))]);
        base.overlay(realtime(&[("ET:A:20261221", update("A", 1, 0))]));
        assert_eq!(base.trip_updates.keys().collect::<Vec<_>>(), ["ET:B", "ET:A:20261221"]);
    }

    #[test]
    fn merge_keeps_the_most_recent() {
        let mut merged = realtime(&[("A", update("A", 5, 1)), ("B", update("B", 5, 1))]);
        merged.merge_latest(&realtime(&[("A", update("A", 6, 2)), ("B", update("B", 5, 2))]));
        assert_eq!(merged.trip_updates.values().map(|entry| entry.expires_at).collect::<Vec<_>>(), [2, 1]);
    }

    #[test]
    fn drops_expired_entities() {
        let mut state = realtime(&[("A", update("A", 0, 99)), ("B", update("B", 0, 100))]);
        state.drop_expired(100);
        assert_eq!(state.trip_updates.keys().collect::<Vec<_>>(), ["B"]);
    }
}
