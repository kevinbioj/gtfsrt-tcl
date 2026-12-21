//! Matches a Pysae schedule with the trips of the TCL GTFS.

use std::{
    cmp::{Ordering, Reverse},
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
};

use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

use super::resolver::GtfsPair;
use crate::gtfs::{Coordinates, Stop, Trip, TripStop};

/// Tolerated gap, in seconds, between the schedules of a stop in Pysae and in TCL to consider them as the same call.
/// Both GTFS are not of the same version: within a minute or two, it is the same schedule; beyond, it is another trip.
const MATCH_TOLERANCE: i64 = 2 * 60;
/// Tolerated gap, in seconds, to attach the other stops of a trip once it has been found: past a stop that only one
/// version serves, the whole remainder of the trip may be shifted by several minutes.
const DRIFT_TOLERANCE: i64 = 15 * 60;
/// Distance, in kilometers, within which two platforms of the same name are the same stop: Pysae sometimes sets a
/// terminus on the platform facing the one that TCL serves.
const SIBLING_STOP_DISTANCE: f64 = 0.3;
/// Mean radius of the Earth, in kilometers.
const EARTH_RADIUS: f64 = 6371.0088;

/// TCL stops by Pysae `stop_sequence`.
type MatchedStops = BTreeMap<u32, TripStop>;

/// The segment of a Pysae trip that a TCL trip covers. It always holds at least one stop.
pub struct MatchedSegment {
    pub trip_id: String,
    pub stops: MatchedStops,
}

impl MatchedSegment {
    /// Whether a Pysae `stop_sequence` lies within the segment.
    pub fn surrounds(&self, sequence: u32) -> bool {
        let first = self.stops.first_key_value().is_some_and(|(first, _)| *first <= sequence);
        first && self.stops.last_key_value().is_some_and(|(last, _)| sequence <= *last)
    }
}

/// Finds in the GTFS of TCL, among `candidates`, the trip or trips that the Pysae schedule `stops` describes. Both GTFS
/// share their stops but not their trip ids, nor always their division into trips: serving the same stops at the same
/// times is what brings them together.
///
/// The selected trip is the one sharing the most stops with the Pysae schedule, in order, each within
/// [`MATCH_TOLERANCE`] (see [`align`]). Its other stops are then attached more loosely (see [`realign`]), and at least
/// half of them must be: below that, it merely is a trip going through the same street at the same time.
///
/// A Pysae trip may cover two in TCL: it runs line 130 back and forth in one go, which TCL describes as two trips. What
/// the first one leaves, at the beginning or at the end, is thus searched in turn, provided that it makes for at least
/// three stops, half of them being found.
///
/// On equal terms, the trip attaching the most stops wins, then the one whose id ends like the Pysae one (the same, or
/// the same trip number in another version of the schedule: "223_S3B-023AM_00201002" for "139_139A-001AM_00201002"),
/// then the one whose schedule deviates the least. This tells apart duplicated trips, which two vehicles run at the same
/// time.
pub fn match_trip(
    pair: &GtfsPair,
    stops: &[TripStop],
    candidates: &[(&str, &Trip)],
    pysae_trip_id: &str,
) -> Vec<MatchedSegment> {
    let mut segments: Vec<MatchedSegment> = Vec::new();
    let mut used = HashSet::new();
    let mut pending = VecDeque::from([(stops, stops.len().min(2))]);

    while let Some((run, minimum)) = pending.pop_front() {
        let unused = candidates.iter().filter(|(trip_id, _)| !used.contains(trip_id));
        let Some(best) = best_candidate(pair, run, unused, pysae_trip_id) else {
            continue;
        };
        if best.stops.len() < minimum || best.stops.len() * 2 < run.len() {
            continue;
        }

        // What it leaves at either end: the continuation of a loop, or what precedes it
        let is_matched = |stop: &TripStop| best.stops.contains_key(&stop.stop_sequence);
        let before = &run[..run.iter().position(is_matched).unwrap_or(0)];
        let after = &run[run.iter().rposition(is_matched).map_or(run.len(), |last| last + 1)..];
        pending.extend([before, after].into_iter().filter(|rest| rest.len() >= 3).map(|rest| (rest, 3)));

        used.insert(best.trip_id);
        segments.push(MatchedSegment { trip_id: best.trip_id.to_owned(), stops: best.stops });
    }

    segments.sort_by_key(|segment| segment.stops.keys().next().copied());
    segments
}

/// A TCL trip set against the Pysae schedule.
struct Candidate<'a> {
    trip_id: &'a str,
    /// Every attached stop.
    stops: MatchedStops,
    /// What the alignment alone found.
    score: u32,
    deviation: i64,
}

fn best_candidate<'a>(
    pair: &GtfsPair,
    stops: &[TripStop],
    candidates: impl Iterator<Item = &'a (&'a str, &'a Trip)>,
    pysae_trip_id: &str,
) -> Option<Candidate<'a>> {
    let mut best: Option<Candidate> = None;
    for (trip_id, trip) in candidates {
        let aligned = align(pair, stops, &trip.stops);
        if aligned.anchors.is_empty() {
            continue;
        }

        let candidate = Candidate {
            trip_id,
            stops: realign(pair, stops, &trip.stops, &aligned.anchors),
            score: aligned.score,
            deviation: aligned.deviation,
        };
        // The first one wins on complete equality
        if best.as_ref().is_none_or(|best| compare(&candidate, best, pysae_trip_id).is_gt()) {
            best = Some(candidate);
        }
    }
    best
}

fn compare(a: &Candidate, b: &Candidate, pysae_trip_id: &str) -> Ordering {
    let rank = |candidate: &Candidate| {
        let suffix = shared_suffix(candidate.trip_id, pysae_trip_id);
        (candidate.score, candidate.stops.len(), suffix, Reverse(candidate.deviation))
    };
    rank(a).cmp(&rank(b))
}

/// Number of characters by which two ids end alike.
fn shared_suffix(a: &str, b: &str) -> usize {
    a.chars().rev().zip(b.chars().rev()).take_while(|(a, b)| a == b).count()
}

#[derive(Default)]
struct Alignment {
    /// Indices in the TCL schedule, by Pysae `stop_sequence`.
    anchors: HashMap<u32, usize>,
    score: u32,
    deviation: i64,
}

/// Aligns the Pysae schedule with the one of a TCL trip: each Pysae stop gets, in order, the first following stop served
/// at the same time, on the same platform or on its sibling, which is worth half as much (see [`place_weight`]).
fn align(pair: &GtfsPair, stops: &[TripStop], schedule: &[TripStop]) -> Alignment {
    let mut alignment = Alignment::default();
    let mut cursor = 0;

    for stop in stops {
        for (index, candidate) in schedule.iter().enumerate().skip(cursor) {
            let Some(gap) = time_gap(candidate, stop).filter(|gap| *gap <= MATCH_TOLERANCE) else {
                continue;
            };
            let weight = place_weight(pair, &candidate.stop_id, &stop.stop_id);
            if weight == 0 {
                continue;
            }

            alignment.anchors.insert(stop.stop_sequence, index);
            alignment.score += weight;
            alignment.deviation += gap;
            cursor = index + 1;
            break;
        }
    }

    alignment
}

/// Attaches to the TCL trip the Pysae stops that the alignment left aside, provided that it serves them in their place,
/// between the stops surrounding each, and within [`DRIFT_TOLERANCE`]. Both versions of the schedule sometimes diverge
/// along the way: the one of Pysae serves an additional stop, and the whole end of the trip runs seven minutes later than
/// in TCL; or TCL shifted its schedule by a few minutes after the first stop. These still are the same stops, and Pysae
/// tells times rather than delays: they hold for the TCL trip.
fn realign(pair: &GtfsPair, stops: &[TripStop], schedule: &[TripStop], anchors: &HashMap<u32, usize>) -> MatchedStops {
    let mut matched: MatchedStops =
        anchors.iter().map(|(sequence, index)| (*sequence, schedule[*index].clone())).collect();
    let anchor_of = |stop: &TripStop| anchors.get(&stop.stop_sequence).copied();

    let mut lower = 0;
    for (position, stop) in stops.iter().enumerate() {
        if let Some(anchor) = anchor_of(stop) {
            lower = anchor + 1;
            continue;
        }

        let upper = stops[position + 1..].iter().find_map(anchor_of).unwrap_or(schedule.len());
        let found = (lower..upper).find(|index| {
            let candidate = &schedule[*index];
            time_gap(candidate, stop).is_some_and(|gap| gap <= DRIFT_TOLERANCE)
                && place_weight(pair, &candidate.stop_id, &stop.stop_id) > 0
        });
        if let Some(index) = found {
            matched.insert(stop.stop_sequence, schedule[index].clone());
            lower = index + 1;
        }
    }

    matched
}

/// Gap between two calls, if both have a time. The TCL arrival is compared with both the Pysae arrival and departure: the
/// terminus of a loop is the arrival of the way there and the departure of the way back.
fn time_gap(tcl_stop: &TripStop, pysae_stop: &TripStop) -> Option<i64> {
    let arrival = tcl_stop.arrival?;
    [pysae_stop.arrival, pysae_stop.departure].into_iter().flatten().map(|time| (arrival - time).abs()).min()
}

/// Whether the TCL platform is the Pysae stop: 2 if it bears its id, 1 if it is its sibling (same name, within
/// [`SIBLING_STOP_DISTANCE`]), 0 otherwise.
///
/// Pysae uses the ids of TCL, but sometimes creates its own stops with ids that TCL gives to others: "20" is a
/// replacement stop in Meyzieu in the former, Acacias in the latter, sixteen kilometers away. The same id thus only
/// counts at the same place. As for the sibling, it often is the facing platform, or the terminus that Pysae created
/// again with its own id.
fn place_weight(pair: &GtfsPair, tcl_stop_id: &str, pysae_stop_id: &str) -> u32 {
    let tcl_stop = pair.tcl.stops.get(tcl_stop_id);
    let pysae_stop = pair.pysae.stops.get(pysae_stop_id);
    let namesake = pair.tcl.stops.get(pysae_stop_id);

    let tcl_position = tcl_stop.and_then(|stop| stop.position);
    let pysae_position = pysae_stop.and_then(|stop| stop.position).or_else(|| namesake.and_then(|stop| stop.position));
    let is_near = tcl_position.zip(pysae_position).map(|(a, b)| haversine(a, b) <= SIBLING_STOP_DISTANCE);

    if tcl_stop_id == pysae_stop_id {
        return if is_near.unwrap_or(true) { 2 } else { 0 };
    }
    if !is_near.unwrap_or(false) {
        return 0;
    }
    let name = |stop: Option<&Stop>| normalize_stop_name(stop.map_or("", |stop| &stop.name));
    u32::from(name(tcl_stop) == name(pysae_stop.or(namesake)))
}

/// The two GTFS write stop names neither with the same case nor with the same accents.
fn normalize_stop_name(name: &str) -> String {
    let plain: String = name.nfd().filter(|char| !is_combining_mark(*char)).flat_map(char::to_lowercase).collect();
    let words = plain.split(|char: char| !char.is_ascii_alphanumeric()).filter(|word| !word.is_empty());
    words.collect::<Vec<_>>().join(" ")
}

/// Great-circle distance between two points, in kilometers.
fn haversine(from: Coordinates, to: Coordinates) -> f64 {
    let delta_latitude = (to.latitude - from.latitude).to_radians();
    let delta_longitude = (to.longitude - from.longitude).to_radians();
    let chord = (delta_latitude / 2.0).sin().powi(2)
        + from.latitude.to_radians().cos() * to.latitude.to_radians().cos() * (delta_longitude / 2.0).sin().powi(2);
    2.0 * EARTH_RADIUS * chord.sqrt().min(1.0).asin()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::gtfs::tests::import;

    const STOPS: &str = "stop_id,stop_name,stop_lat,stop_lon\n\
        A,Gare,45.70,4.80\nB,Mairie,45.71,4.80\nB2,MAIRIÉ,45.7101,4.80\nC,Stade,45.72,4.80\nD,Lycée,45.73,4.80\n\
        E,École,45.74,4.80\n";

    fn pair(trips: &str, stop_times: &str) -> GtfsPair {
        let gtfs = import(&[
            ("routes.txt", "route_id\nR\n"),
            ("stops.txt", STOPS),
            ("trips.txt", &format!("trip_id,route_id\n{trips}")),
            ("stop_times.txt", &format!("trip_id,stop_sequence,stop_id,arrival_time,departure_time\n{stop_times}")),
        ]);
        let gtfs = Arc::new(gtfs.unwrap());
        GtfsPair { pysae: gtfs.clone(), tcl: gtfs }
    }

    fn stops(calls: &[(&str, i64)]) -> Vec<TripStop> {
        let stop = |(index, (stop_id, minute)): (usize, &(&str, i64))| TripStop {
            stop_sequence: index as u32,
            stop_id: (*stop_id).to_owned(),
            arrival: Some(8 * 3600 + minute * 60),
            departure: Some(8 * 3600 + minute * 60),
        };
        calls.iter().enumerate().map(stop).collect()
    }

    /// (trip id, (Pysae sequence, TCL stop id) of each stop) of the segments found among all trips.
    fn matched(pair: &GtfsPair, stops: &[TripStop], pysae_trip_id: &str) -> Vec<(String, Vec<(u32, String)>)> {
        let candidates: Vec<_> = pair.tcl.trips.iter().map(|(id, trip)| (id.as_str(), trip)).collect();
        match_trip(pair, stops, &candidates, pysae_trip_id)
            .into_iter()
            .map(|segment| {
                (segment.trip_id, segment.stops.into_iter().map(|(key, stop)| (key, stop.stop_id)).collect())
            })
            .collect()
    }

    fn expected(trip_id: &str, stops: &[(u32, &str)]) -> (String, Vec<(u32, String)>) {
        (trip_id.to_owned(), stops.iter().map(|(sequence, id)| (*sequence, (*id).to_owned())).collect())
    }

    #[test]
    fn matches_siblings_and_drifting_stops() {
        let pair = pair("T,R\n", "T,1,A,8:00:00,8:00:00\nT,2,B,8:02:00,8:02:00\nT,3,C,8:04:00,8:04:00\n");
        let found = matched(&pair, &stops(&[("A", 1), ("B2", 3), ("C", 14)]), "P");
        assert_eq!(found, [expected("T", &[(0, "A"), (1, "B"), (2, "C")])]);
    }

    #[test]
    fn suffix_tells_duplicated_trips_apart() {
        let calls = |id| format!("{id},1,A,8:00:00,8:00:00\n{id},2,B,8:02:00,8:02:00\n");
        let pair = pair("X_01,R\nX_02,R\n", &(calls("X_01") + &calls("X_02")));
        assert_eq!(matched(&pair, &stops(&[("A", 0), ("B", 2)]), "Y_02")[0].0, "X_02");
        assert_eq!(matched(&pair, &stops(&[("A", 0), ("B", 2)]), "none")[0].0, "X_01");
    }

    #[test]
    fn splits_a_round_trip() {
        let pair = pair(
            "OUT,R\nBACK,R\n",
            "OUT,1,A,8:00:00,8:00:00\nOUT,2,B,8:02:00,8:02:00\nOUT,3,C,8:04:00,8:04:00\nOUT,4,D,8:06:00,8:06:00\n\
             BACK,1,D,8:10:00,8:10:00\nBACK,2,C,8:12:00,8:12:00\nBACK,3,B,8:14:00,8:14:00\n",
        );
        let calls = stops(&[("A", 0), ("B", 2), ("C", 4), ("D", 6), ("D", 10), ("C", 12), ("B", 14)]);
        let found = matched(&pair, &calls, "P");
        let out = expected("OUT", &[(0, "A"), (1, "B"), (2, "C"), (3, "D")]);
        assert_eq!(found, [out, expected("BACK", &[(4, "D"), (5, "C"), (6, "B")])]);
    }

    #[test]
    fn rejects_trips_merely_crossing() {
        let pair = pair("T,R\n", "T,1,A,8:00:00,8:00:00\nT,2,E,8:30:00,8:30:00\n");
        assert!(matched(&pair, &stops(&[("A", 0), ("B", 2), ("C", 4)]), "P").is_empty());
    }

    #[test]
    fn normalizes_stop_names() {
        assert_eq!(normalize_stop_name(" Hôtel-de-Ville  (L. Pradel)"), "hotel de ville l pradel");
    }
}
