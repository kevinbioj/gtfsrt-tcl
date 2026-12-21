//! Translates a Pysae feed to the ids of TCL.

use super::{
    matching::MatchedSegment,
    resolver::{ResolvedTrip, TripResolver},
};
use anyhow::Result;

use crate::{
    gtfs::{Gtfs, Trip},
    gtfs_rt::{
        FeedMessage, StopScheduleRelationship, StopTimeEvent, StopTimeUpdate, TripDescriptor, TripScheduleRelationship,
        TripUpdate, VehicleDescriptor, VehiclePosition,
    },
    realtime::{
        Entities, Expiring, RETENTION, Realtime, keep_latest, trip_entity_id, vehicle_descriptor, vehicle_entity_id,
        vehicle_id,
    },
};

/// Translates the trips of a feed (one may cover two of TCL), their stops, renumbered after TCL, and their vehicles. A
/// trip that is not found in the GTFS of TCL is left out; its vehicle at least keeps its line, when it is certain.
pub fn translate(feed: &FeedMessage, resolver: &mut TripResolver, operator: &str) -> Result<Realtime> {
    let mut realtime = Realtime::default();
    resolver.keep_days_of(feed.entity.iter().map(|entity| match (&entity.trip_update, &entity.vehicle) {
        (Some(update), _) => update.trip.as_ref(),
        (None, Some(vehicle)) => vehicle.trip.as_ref(),
        (None, None) => None,
    }));

    for update in feed.entity.iter().filter_map(|entity| entity.trip_update.as_ref()) {
        let Some(resolved) = resolver.resolve(update.trip.as_ref())? else {
            continue;
        };
        for segment in &resolved.segments {
            if let Some(entry) = translate_trip_update(update, &resolved, segment, resolver, operator) {
                let id = trip_entity_id(&segment.trip_id, Some(&resolved.date));
                keep_latest(&mut realtime.trip_updates, id, entry);
            }
        }
    }

    // After the trip updates: a vehicle expires along with the trip it runs
    for vehicle in feed.entity.iter().filter_map(|entity| entity.vehicle.as_ref()) {
        let Some(resolved) = resolver.resolve(vehicle.trip.as_ref())? else {
            continue;
        };
        if let Some((id, entry)) = translate_vehicle(vehicle, &resolved, resolver, &realtime.trip_updates, operator) {
            keep_latest(&mut realtime.vehicle_positions, vehicle_entity_id(&id), entry);
        }
    }

    Ok(realtime)
}

fn translate_trip_update(
    source: &TripUpdate,
    resolved: &ResolvedTrip,
    segment: &MatchedSegment,
    resolver: &TripResolver,
    operator: &str,
) -> Option<Expiring<TripUpdate>> {
    let tcl = &resolver.pair.tcl;
    let pysae_trip = resolver.pair.pysae.trips.get(&resolved.pysae_trip_id);
    let relationship = source.trip.as_ref().and_then(|trip| trip.schedule_relationship);
    let canceled = relationship == Some(TripScheduleRelationship::Canceled.into());

    let stop_time_update: Vec<_> = if canceled {
        Vec::new()
    } else {
        let updates = source.stop_time_update.iter();
        updates.filter_map(|update| translate_stop_time_update(update, pysae_trip, segment)).collect()
    };
    if !canceled && stop_time_update.is_empty() {
        return None;
    }

    let time_of = |update: &StopTimeUpdate| update.departure.or(update.arrival)?.time;
    let last_time = stop_time_update.iter().filter_map(time_of).max().filter(|time| *time > 0);
    // Once canceled, it no longer tells its calls: its scheduled arrival makes it expire
    let expires_at = match last_time {
        Some(time) => time + RETENTION,
        None => scheduled_expiry(resolved.midnight, tcl.trips.get(&segment.trip_id))?,
    };

    let relationship = if canceled { TripScheduleRelationship::Canceled } else { TripScheduleRelationship::Scheduled };
    let value = TripUpdate {
        trip: Some(trip_descriptor(tcl, &segment.trip_id, &resolved.date, relationship)),
        stop_time_update,
        vehicle: source.vehicle.as_ref().map(|vehicle| translate_vehicle_descriptor(vehicle, operator).1),
        timestamp: source.timestamp,
    };
    Some(Expiring { value, expires_at })
}

/// Expiry of a trip whose calls the source does not tell, if its schedule does.
fn scheduled_expiry(midnight: i64, trip: Option<&Trip>) -> Option<i64> {
    Some(midnight + trip?.end()? + RETENTION)
}

/// Brings a call to the matching TCL stop in this segment. Pysae tells times, never delays: these would be relative to its
/// own schedule, not to the one of TCL.
fn translate_stop_time_update(
    update: &StopTimeUpdate,
    pysae_trip: Option<&Trip>,
    segment: &MatchedSegment,
) -> Option<StopTimeUpdate> {
    let sequence = sequence_of(update.stop_sequence, update.stop_id.as_deref(), pysae_trip)?;
    let stop = segment.stops.get(&sequence)?;

    let arrival = translate_stop_time_event(update.arrival);
    let departure = translate_stop_time_event(update.departure);
    let scheduled = StopScheduleRelationship::Scheduled.into();
    let relationship = update.schedule_relationship.unwrap_or(scheduled);
    // A served stop without times tells nothing
    if arrival.is_none() && departure.is_none() && relationship == scheduled {
        return None;
    }

    Some(StopTimeUpdate {
        stop_sequence: Some(stop.stop_sequence),
        arrival,
        departure,
        stop_id: Some(stop.stop_id.clone()),
        schedule_relationship: Some(relationship),
    })
}

fn translate_stop_time_event(event: Option<StopTimeEvent>) -> Option<StopTimeEvent> {
    let event = event.filter(|event| event.time.is_some_and(|time| time != 0))?;
    Some(StopTimeEvent { delay: None, ..event })
}

/// Pysae leaves a vehicle on its last trip as long as it does not start another one, even back at the depot: it is only
/// published as long as this trip holds, all segments included, as SIRI Lite does, which only knows running vehicles.
fn translate_vehicle(
    source: &VehiclePosition,
    resolved: &ResolvedTrip,
    resolver: &TripResolver,
    trip_updates: &Entities<TripUpdate>,
    operator: &str,
) -> Option<(String, Expiring<VehiclePosition>)> {
    let position = source.position?;
    let source_vehicle = source.vehicle.as_ref()?;
    let timestamp = source.timestamp.filter(|timestamp| *timestamp > 0)?;

    let tcl = &resolver.pair.tcl;
    let pysae_trip = resolver.pair.pysae.trips.get(&resolved.pysae_trip_id);
    let sequence = sequence_of(source.current_stop_sequence, source.stop_id.as_deref(), pysae_trip);
    let segment = segment_at(&resolved.segments, sequence);
    let stop = segment.zip(sequence).and_then(|(segment, sequence)| segment.stops.get(&sequence));

    let (trip, trip_expires_at) = match segment {
        Some(segment) => {
            let expiry_of = |segment: &MatchedSegment| {
                let update = trip_updates.get(&trip_entity_id(&segment.trip_id, Some(&resolved.date)));
                let scheduled = || scheduled_expiry(resolved.midnight, tcl.trips.get(&segment.trip_id));
                update.map(|update| update.expires_at).or_else(scheduled)
            };
            let relationship = TripScheduleRelationship::Scheduled;
            let trip = trip_descriptor(tcl, &segment.trip_id, &resolved.date, relationship);
            (trip, resolved.segments.iter().filter_map(expiry_of).max()?)
        }
        None => {
            // The line, when it is certain, is better than nothing
            let route_ids = resolver.tcl_routes_of(source.trip.as_ref()?.route_id.as_deref()?);
            let [route_id] = route_ids[..] else {
                return None;
            };
            let trip = TripDescriptor { route_id: Some(route_id.to_owned()), ..Default::default() };
            (trip, scheduled_expiry(resolved.midnight, pysae_trip)?)
        }
    };

    let (id, vehicle) = translate_vehicle_descriptor(source_vehicle, operator);
    let value = VehiclePosition {
        trip: Some(trip),
        position: Some(position),
        current_stop_sequence: stop.map(|stop| stop.stop_sequence),
        current_status: stop.and(source.current_status),
        timestamp: Some(timestamp),
        congestion_level: source.congestion_level,
        stop_id: stop.map(|stop| stop.stop_id.clone()),
        vehicle: Some(vehicle),
        occupancy_status: source.occupancy_status,
    };
    Some((id, Expiring { value, expires_at: trip_expires_at.min(timestamp as i64 + RETENTION) }))
}

fn translate_vehicle_descriptor(vehicle: &VehicleDescriptor, operator: &str) -> (String, VehicleDescriptor) {
    let id = match &vehicle.label {
        Some(label) => vehicle_id(operator, label),
        None => vehicle_id(operator, &format!("UNKNOWN_{}", vehicle.id.as_deref().unwrap_or_default())),
    };
    let license_plate = vehicle.license_plate.clone().filter(|plate| !plate.is_empty());
    (id.clone(), VehicleDescriptor { license_plate, ..vehicle_descriptor(id) })
}

fn trip_descriptor(
    tcl: &Gtfs,
    trip_id: &str,
    start_date: &str,
    relationship: TripScheduleRelationship,
) -> TripDescriptor {
    let trip = tcl.trips.get(trip_id);
    TripDescriptor {
        trip_id: Some(trip_id.to_owned()),
        start_date: Some(start_date.to_owned()),
        schedule_relationship: Some(relationship.into()),
        route_id: trip.map(|trip| trip.route_id.clone()),
        direction_id: trip.and_then(|trip| trip.direction_id),
    }
}

/// `stop_sequence` of a stop in Pysae, which sometimes only gives its `stop_id`.
fn sequence_of(stop_sequence: Option<u32>, stop_id: Option<&str>, pysae_trip: Option<&Trip>) -> Option<u32> {
    stop_sequence.or_else(|| {
        let stop_id = stop_id?;
        Some(pysae_trip?.stops.iter().find(|stop| stop.stop_id == stop_id)?.stop_sequence)
    })
}

/// Segment where a Pysae stop lies: the one surrounding it, or the first one.
fn segment_at(segments: &[MatchedSegment], sequence: Option<u32>) -> Option<&MatchedSegment> {
    let around = sequence.and_then(|sequence| segments.iter().find(|segment| segment.surrounds(sequence)));
    around.or(segments.first())
}
