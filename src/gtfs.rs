//! GTFS model and import from a zip archive.

use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    io::{Read, Seek},
};

use anyhow::{Context, Result, ensure};
use csv::{ByteRecord, ReaderBuilder};
use indexmap::IndexMap;
use jiff::{Timestamp, civil::Date, tz::TimeZone};
use zip::{ZipArchive, result::ZipError};

const TIMEZONE: &str = "Europe/Paris";
const DATE_FORMAT: &str = "%Y%m%d";

pub struct Route {
    /// Commercial name ("C1", "T3"), or the id by default.
    pub name: String,
    pub agency_id: Option<String>,
}

pub struct Stop {
    pub name: String,
    pub position: Option<Coordinates>,
}

#[derive(Clone, Copy)]
pub struct Coordinates {
    pub latitude: f64,
    pub longitude: f64,
}

/// A stop in the schedule of a trip. Times are in seconds since the midnight of the service day: beyond 86,400 for a
/// trip running over the next day.
#[derive(Clone, Debug, PartialEq)]
pub struct TripStop {
    pub stop_sequence: u32,
    pub stop_id: String,
    pub arrival: Option<i64>,
    pub departure: Option<i64>,
}

pub struct Trip {
    pub route_id: String,
    pub direction_id: Option<u32>,
    pub service_id: String,
    /// Sorted by sequence.
    pub stops: Vec<TripStop>,
}

impl Trip {
    /// Scheduled end of the trip, in the unit of [`TripStop`].
    pub fn end(&self) -> Option<i64> {
        self.stops.iter().rev().find_map(|stop| stop.arrival.or(stop.departure))
    }
}

struct Calendar {
    /// Monday first.
    weekdays: [bool; 7],
    /// Inclusive bounds, formatted as `YYYYMMDD`. Empty when the file does not hold them.
    start_date: String,
    end_date: String,
}

/// A static GTFS, in file order.
pub struct Gtfs {
    pub routes: IndexMap<String, Route>,
    /// Platforms only: stations, entrances, nodes and boarding areas are left out.
    pub stops: HashMap<String, Stop>,
    pub trips: IndexMap<String, Trip>,
    calendars: HashMap<String, Calendar>,
    /// Service id → `YYYYMMDD` date → whether the service is added or removed.
    calendar_exceptions: HashMap<String, HashMap<String, bool>>,
}

/// A service day: its midnight, as a Unix timestamp in seconds, and the services operating on it.
pub struct ServiceDay {
    pub midnight: i64,
    pub services: HashSet<String>,
}

impl Gtfs {
    /// Imports a GTFS, with the trips of the routes that `keeps_trips_of` selects.
    pub fn from_zip(archive: impl Read + Seek, keeps_trips_of: impl Fn(&Route) -> bool) -> Result<Self> {
        let mut archive = Archive(ZipArchive::new(archive)?);
        let routes = import_routes(&mut archive)?;
        let stops = import_stops(&mut archive)?;
        let trips = import_trips(&mut archive, |route_id| routes.get(route_id).is_some_and(&keeps_trips_of))?;
        let calendars = import_calendars(&mut archive)?;
        let calendar_exceptions = import_calendar_exceptions(&mut archive)?;
        Ok(Self { routes, stops, trips, calendars, calendar_exceptions })
    }

    /// Ids of the routes bearing a commercial name.
    pub fn routes_named<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a str> {
        self.routes.iter().filter(move |(_, route)| route.name == name).map(|(id, _)| id.as_str())
    }

    pub fn service_day(&self, date: Date) -> Result<ServiceDay> {
        let timezone = TimeZone::get(TIMEZONE)?;
        let midnight = date.to_zoned_datetime(timezone)?.timestamp().as_second();
        Ok(ServiceDay { midnight, services: self.active_services(date) })
    }

    fn active_services(&self, date: Date) -> HashSet<String> {
        let weekday = date.weekday().to_monday_zero_offset() as usize;
        let date = format_date(date);

        let mut services: HashSet<String> = self
            .calendars
            .iter()
            .filter(|(_, calendar)| {
                calendar.weekdays[weekday]
                    && (calendar.start_date.is_empty() || date >= calendar.start_date)
                    && (calendar.end_date.is_empty() || date <= calendar.end_date)
            })
            .map(|(id, _)| id.clone())
            .collect();

        for (id, exceptions) in &self.calendar_exceptions {
            match exceptions.get(&date) {
                Some(true) => {
                    services.insert(id.clone());
                }
                Some(false) => {
                    services.remove(id);
                }
                None => {}
            }
        }
        services
    }
}

/// Current date in the timezone of the network.
pub fn today() -> Date {
    let timezone = TimeZone::get(TIMEZONE).expect("the timezone database is bundled");
    Timestamp::now().to_zoned_datetime(timezone).date()
}

pub fn format_date(date: Date) -> String {
    date.strftime(DATE_FORMAT).to_string()
}

pub fn parse_date(input: &str) -> Option<Date> {
    let valid = input.len() == 8 && input.bytes().all(|byte| byte.is_ascii_digit());
    valid.then(|| Date::strptime(DATE_FORMAT, input).ok())?
}

// --- Archive

struct Archive<R>(ZipArchive<R>);

impl<R: Read + Seek> Archive<R> {
    /// Calls `on_row` with the required then the optional columns of each row. A missing optional column reads as
    /// empty; rows lacking a required value are skipped. Returns the number of rows read: none if the file, or one of
    /// its required columns, does not exist.
    fn read_optional<const REQUIRED: usize, const OPTIONAL: usize>(
        &mut self,
        name: &str,
        required: [&str; REQUIRED],
        optional: [&str; OPTIONAL],
        mut on_row: impl FnMut([&str; REQUIRED], [&str; OPTIONAL]),
    ) -> Result<usize> {
        // Rows are streamed: the stop times of TCL alone weigh 180 MB
        let file = match self.0.by_name(name) {
            Ok(file) => file,
            Err(ZipError::FileNotFound) => return Ok(0),
            Err(error) => return Err(error).with_context(|| format!("Unable to read {name}")),
        };
        let mut reader = ReaderBuilder::new().flexible(true).from_reader(file);

        let headers = reader.byte_headers().with_context(|| format!("Unable to read {name}"))?;
        let index_of = |column: &str| headers.iter().position(|header| header == column.as_bytes());
        let required = required.map(index_of);
        let optional = optional.map(index_of);
        if required.contains(&None) {
            return Ok(0);
        }

        let mut rows = 0;
        let mut record = ByteRecord::new();
        while reader.read_byte_record(&mut record).with_context(|| format!("Unable to read {name}"))? {
            let field = |index: Option<usize>| {
                index.and_then(|index| record.get(index)).map_or(Cow::Borrowed(""), String::from_utf8_lossy)
            };
            let required = required.map(field);
            if required.iter().any(|value| value.is_empty()) {
                continue;
            }
            let optional = optional.map(field);
            on_row(required.each_ref().map(|value| &**value), optional.each_ref().map(|value| &**value));
            rows += 1;
        }
        Ok(rows)
    }

    /// Same as `read_optional`, for a file without which the GTFS is worthless.
    fn read<const REQUIRED: usize, const OPTIONAL: usize>(
        &mut self,
        name: &str,
        required: [&str; REQUIRED],
        optional: [&str; OPTIONAL],
        on_row: impl FnMut([&str; REQUIRED], [&str; OPTIONAL]),
    ) -> Result<()> {
        ensure!(self.read_optional(name, required, optional, on_row)? > 0, "The GTFS has no usable {name}");
        Ok(())
    }
}

// --- Import

fn import_routes(archive: &mut Archive<impl Read + Seek>) -> Result<IndexMap<String, Route>> {
    let mut routes = IndexMap::new();
    archive.read("routes.txt", ["route_id"], ["route_short_name", "agency_id"], |[id], [name, agency_id]| {
        let name = if name.trim().is_empty() { id } else { name.trim() };
        routes.insert(id.to_owned(), Route { name: name.to_owned(), agency_id: non_empty(agency_id) });
    })?;
    Ok(routes)
}

fn import_stops(archive: &mut Archive<impl Read + Seek>) -> Result<HashMap<String, Stop>> {
    let mut stops = HashMap::new();
    let optional = ["stop_lat", "stop_lon", "location_type"];
    archive.read("stops.txt", ["stop_id", "stop_name"], optional, |[id, name], [latitude, longitude, kind]| {
        if !matches!(kind, "" | "0") {
            return;
        }
        let position = match (latitude.trim().parse(), longitude.trim().parse()) {
            (Ok(latitude), Ok(longitude)) => Some(Coordinates { latitude, longitude }),
            _ => None,
        };
        stops.insert(id.to_owned(), Stop { name: name.to_owned(), position });
    })?;
    Ok(stops)
}

fn import_trips(
    archive: &mut Archive<impl Read + Seek>,
    keeps_route: impl Fn(&str) -> bool,
) -> Result<IndexMap<String, Trip>> {
    let mut trips = IndexMap::new();
    let optional = ["direction_id", "service_id"];
    archive.read("trips.txt", ["trip_id", "route_id"], optional, |[id, route_id], [direction_id, service_id]| {
        if keeps_route(route_id) {
            let trip = Trip {
                route_id: route_id.to_owned(),
                direction_id: direction_id.parse().ok(),
                service_id: service_id.to_owned(),
                stops: Vec::new(),
            };
            trips.insert(id.to_owned(), trip);
        }
    })?;

    let required = ["trip_id", "stop_id", "stop_sequence"];
    let optional = ["arrival_time", "departure_time"];
    archive.read("stop_times.txt", required, optional, |[trip_id, stop_id, sequence], [arrival, departure]| {
        if let (Some(trip), Ok(stop_sequence)) = (trips.get_mut(trip_id), sequence.trim().parse()) {
            trip.stops.push(TripStop {
                stop_sequence,
                stop_id: stop_id.to_owned(),
                arrival: parse_time(arrival),
                departure: parse_time(departure),
            });
        }
    })?;

    for trip in trips.values_mut() {
        trip.stops.sort_by_key(|stop| stop.stop_sequence);
    }
    Ok(trips)
}

fn import_calendars(archive: &mut Archive<impl Read + Seek>) -> Result<HashMap<String, Calendar>> {
    let mut calendars = HashMap::new();
    let required = ["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
    archive.read_optional(
        "calendar.txt",
        required,
        ["start_date", "end_date"],
        |[service_id, weekdays @ ..], [start_date, end_date]| {
            let calendar = Calendar {
                weekdays: weekdays.map(|day| day == "1"),
                start_date: start_date.to_owned(),
                end_date: end_date.to_owned(),
            };
            calendars.insert(service_id.to_owned(), calendar);
        },
    )?;
    Ok(calendars)
}

fn import_calendar_exceptions(
    archive: &mut Archive<impl Read + Seek>,
) -> Result<HashMap<String, HashMap<String, bool>>> {
    let mut exceptions: HashMap<String, HashMap<String, bool>> = HashMap::new();
    let required = ["service_id", "date", "exception_type"];
    archive.read_optional("calendar_dates.txt", required, [], |[service_id, date, exception_type], []| {
        let added = match exception_type {
            "1" => true,
            "2" => false,
            _ => return,
        };
        exceptions.entry(service_id.to_owned()).or_default().insert(date.to_owned(), added);
    })?;
    Ok(exceptions)
}

/// Parses `H:MM:SS` or `H:MM`, where hours may exceed 23, to seconds since midnight.
fn parse_time(input: &str) -> Option<i64> {
    let mut parts = input.split(':').map(|part| part.trim().parse::<i64>().ok());
    let (hours, minutes) = (parts.next()??, parts.next()??);
    let seconds = parts.next().unwrap_or(Some(0))?;
    Some(hours * 3600 + minutes * 60 + seconds)
}

fn non_empty(value: &str) -> Option<String> {
    (!value.is_empty()).then(|| value.to_owned())
}

#[cfg(test)]
pub mod tests {
    use std::io::{Cursor, Write};

    use jiff::civil::date;
    use zip::{ZipWriter, write::SimpleFileOptions};

    use super::*;

    pub fn import(files: &[(&str, &str)]) -> Result<Gtfs> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, content) in files {
            zip.start_file(*name, SimpleFileOptions::default()).unwrap();
            zip.write_all(content.as_bytes()).unwrap();
        }
        Gtfs::from_zip(zip.finish().unwrap(), |route| route.name != "ignored")
    }

    fn base() -> Vec<(&'static str, &'static str)> {
        vec![
            ("routes.txt", "\u{feff}route_id,route_short_name\r\nR,1\r\nN,\r\nI,ignored\r\n"),
            (
                "stops.txt",
                "stop_id,stop_name,stop_lat,stop_lon,location_type\nA,\"a, \"\"b\"\"\",45.7,4.8,0\nS,s,,,1\n",
            ),
            ("trips.txt", "trip_id,service_id,route_id,direction_id\nT,S,R,1\nX,S,unknown,0\nY,S,I,0\nZ,S,N,\n"),
            (
                "stop_times.txt",
                "trip_id,stop_sequence,stop_id,arrival_time,departure_time\nT,2,B,,25:10:00\nT,1,A,8:05:30,8:06\nT,3,C,,\n",
            ),
            (
                "calendar.txt",
                "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n\
                 S,1,1,1,1,1,0,0,20261201,20261231\n",
            ),
            ("calendar_dates.txt", "service_id,date,exception_type\nS,20261225,2\nS,20261226,1\n"),
        ]
    }

    #[test]
    fn imports_and_sorts() {
        let gtfs = import(&base()).unwrap();
        assert_eq!(gtfs.trips.keys().collect::<Vec<_>>(), ["T", "Z"]);
        assert_eq!(gtfs.routes["N"].name, "N");
        assert_eq!(gtfs.routes_named("1").collect::<Vec<_>>(), ["R"]);
        assert_eq!(gtfs.stops.len(), 1);
        assert_eq!(gtfs.stops["A"].name, "a, \"b\"");

        let trip = &gtfs.trips["T"];
        assert_eq!(trip.direction_id, Some(1));
        assert_eq!(gtfs.trips["Z"].direction_id, None);
        assert_eq!(trip.stops[0].arrival, Some(8 * 3600 + 5 * 60 + 30));
        assert_eq!(trip.stops[0].departure, Some(8 * 3600 + 6 * 60));
        assert_eq!(trip.end(), Some(25 * 3600 + 600));
    }

    #[test]
    fn services_follow_calendar_and_exceptions() {
        let gtfs = import(&base()).unwrap();
        let operates = |date| gtfs.service_day(date).unwrap().services.contains("S");
        assert!(operates(date(2026, 12, 24)));
        assert!(!operates(date(2026, 12, 25))); // excluded Friday
        assert!(operates(date(2026, 12, 26))); // included Saturday
        assert!(!operates(date(2026, 12, 27))); // Sunday
        assert!(!operates(date(2027, 1, 4))); // out of range
    }

    #[test]
    fn missing_mandatory_file_is_an_error() {
        let files: Vec<_> = base().into_iter().filter(|(name, _)| *name != "stop_times.txt").collect();
        assert!(import(&files).is_err());
    }

    #[test]
    fn parses_dates() {
        assert_eq!(parse_date("20261221"), Some(date(2026, 12, 21)));
        assert_eq!(parse_date("20261321"), None);
        assert_eq!(parse_date(""), None);
        assert_eq!(format_date(date(2026, 1, 2)), "20260102");
    }
}
