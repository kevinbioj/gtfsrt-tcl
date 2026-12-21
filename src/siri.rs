//! Client for the SIRI Lite API of TCL.

pub mod alerts;
mod operators;
pub mod realtime;

use std::time::Duration;

use anyhow::{Context, Result, bail};
use jiff::Timestamp;
use reqwest::Client;
use serde::{Deserialize, de::DeserializeOwned};

const API_URL: &str = "https://data.grandlyon.com/siri-lite/2.0";
const TIMEOUT: Duration = Duration::from_secs(30);

pub struct SiriClient {
    client: Client,
    user: String,
    password: String,
}

impl SiriClient {
    /// `credentials` are formatted as `user:password`.
    pub fn new(client: Client, credentials: &str) -> Result<Self> {
        let (user, password) = credentials.split_once(':').context("API credentials must be 'user:password'")?;
        Ok(Self { client, user: user.to_owned(), password: password.to_owned() })
    }

    async fn fetch_estimated_journeys(&self) -> Result<Vec<EstimatedVehicleJourney>> {
        let delivery: EstimatedTimetable = self.fetch("estimated-timetables").await?;
        let frames =
            delivery.estimated_timetable_delivery.into_iter().flat_map(|it| it.estimated_journey_version_frame);
        Ok(frames.flat_map(|frame| frame.estimated_vehicle_journey).collect())
    }

    async fn fetch_vehicle_activities(&self) -> Result<Vec<VehicleActivity>> {
        let delivery: VehicleMonitoring = self.fetch("vehicle-monitoring").await?;
        Ok(delivery.vehicle_monitoring_delivery.into_iter().flat_map(|it| it.vehicle_activity).collect())
    }

    async fn fetch_situations(&self) -> Result<Vec<Situation>> {
        let delivery: SituationExchange = self.fetch("situation-exchange").await?;
        let deliveries = delivery.situation_exchange_delivery.into_iter();
        Ok(deliveries.flat_map(|it| it.situations.pt_situation_element).collect())
    }

    async fn fetch<T: DeserializeOwned>(&self, service: &str) -> Result<T> {
        let response = self
            .client
            .get(format!("{API_URL}/{service}.json"))
            .basic_auth(&self.user, Some(&self.password))
            .timeout(TIMEOUT)
            .send()
            .await?;
        if !response.status().is_success() {
            bail!("Unable to fetch SIRI Lite {service} (HTTP {})", response.status().as_u16());
        }

        let body = response.bytes().await?;
        let response: Response<T> =
            serde_json::from_slice(&body).with_context(|| format!("Unexpected SIRI Lite {service} response"))?;
        Ok(response.siri.service_delivery)
    }
}

// --- References

/// The id that a SIRI reference holds: "54" for "ActIV:Line::54:LOC".
fn parse_ref(reference: &str) -> Option<&str> {
    reference.split(':').nth(3)
}

/// The id of a trip, some characters of which the source escapes the .NET way ("_x005F_").
fn parse_trip_ref(reference: &str) -> Option<String> {
    let mut unescaped = String::with_capacity(reference.len());
    let mut rest = reference;
    while let Some(start) = rest.find("_x") {
        let code = rest.get(start + 2..start + 6).filter(|code| code.bytes().all(|byte| byte.is_ascii_hexdigit()));
        let char = code.and_then(|code| char::from_u32(u32::from_str_radix(code, 16).ok()?));
        match char.filter(|_| rest[start + 6..].starts_with('_')) {
            Some(char) => {
                unescaped.push_str(&rest[..start]);
                unescaped.push(char);
                rest = &rest[start + 7..];
            }
            None => {
                unescaped.push_str(&rest[..start + 1]);
                rest = &rest[start + 1..];
            }
        }
    }
    unescaped.push_str(rest);
    parse_ref(&unescaped).map(ToOwned::to_owned)
}

// --- Responses

#[derive(Deserialize)]
struct Response<T> {
    #[serde(rename = "Siri")]
    siri: Siri<T>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Siri<T> {
    service_delivery: T,
}

#[derive(Deserialize)]
struct Value {
    value: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct EstimatedTimetable {
    estimated_timetable_delivery: Vec<EstimatedTimetableDelivery>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct EstimatedTimetableDelivery {
    #[serde(default)]
    estimated_journey_version_frame: Vec<EstimatedJourneyVersionFrame>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct EstimatedJourneyVersionFrame {
    #[serde(default)]
    estimated_vehicle_journey: Vec<EstimatedVehicleJourney>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct EstimatedVehicleJourney {
    recorded_at_time: Timestamp,
    line_ref: Value,
    /// "inbound" or "outbound".
    direction_ref: Value,
    framed_vehicle_journey_ref: FramedVehicleJourneyRef,
    estimated_calls: EstimatedCalls,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct FramedVehicleJourneyRef {
    dated_vehicle_journey_ref: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct EstimatedCalls {
    estimated_call: Vec<EstimatedCall>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct EstimatedCall {
    stop_point_ref: Option<Value>,
    order: u32,
    aimed_arrival_time: Option<Timestamp>,
    expected_arrival_time: Option<Timestamp>,
    aimed_departure_time: Option<Timestamp>,
    expected_departure_time: Option<Timestamp>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct VehicleMonitoring {
    vehicle_monitoring_delivery: Vec<VehicleMonitoringDelivery>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct VehicleMonitoringDelivery {
    #[serde(default)]
    vehicle_activity: Vec<VehicleActivity>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct VehicleActivity {
    recorded_at_time: Timestamp,
    vehicle_monitoring_ref: Value,
    monitored_vehicle_journey: MonitoredVehicleJourney,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct MonitoredVehicleJourney {
    line_ref: Value,
    /// "inbound" or "outbound".
    direction_ref: Value,
    framed_vehicle_journey_ref: FramedVehicleJourneyRef,
    vehicle_location: VehicleLocation,
    occupancy: Option<String>,
    bearing: Option<f32>,
    /// ISO 8601 duration.
    delay: Option<String>,
    /// `IN_PROGRESS`, `AT_ORIGIN`… Missing for some vehicles, trams notably.
    vehicle_status: Option<String>,
    monitored_call: Option<MonitoredCall>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct VehicleLocation {
    longitude: f32,
    latitude: f32,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct MonitoredCall {
    aimed_departure_time: Option<Timestamp>,
    stop_point_ref: Value,
    order: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SituationExchange {
    situation_exchange_delivery: Vec<SituationExchangeDelivery>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SituationExchangeDelivery {
    #[serde(default)]
    situations: Situations,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
struct Situations {
    pt_situation_element: Vec<Situation>,
}

/// A situation of the TCL Situation Exchange. Each alert comes twice, only the text of which differs: `…_1` holds the
/// whole description, `…_2` a short title (see `alerts`).
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Situation {
    situation_number: Value,
    #[serde(default)]
    validity_period: Vec<ValidityPeriod>,
    #[serde(default)]
    description: Vec<Text>,
    #[serde(default)]
    summary: Vec<Text>,
    #[serde(default)]
    references: References,
    #[serde(default)]
    consequences: Consequences,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ValidityPeriod {
    start_time: Option<String>,
    end_time: Option<String>,
}

#[derive(Deserialize)]
struct Text {
    value: String,
    lang: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
struct References {
    related_to_ref: Vec<RelatedToRef>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RelatedToRef {
    situation_number: Option<Value>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
struct Consequences {
    consequence: Vec<Consequence>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
struct Consequence {
    affects: Affects,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
struct Affects {
    networks: Networks,
    stop_points: StopPoints,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
struct Networks {
    affected_network: Vec<AffectedNetwork>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
struct AffectedNetwork {
    affected_line: Vec<AffectedLine>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct AffectedLine {
    line_ref: Value,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
struct StopPoints {
    affected_stop_point: Vec<AffectedStopPoint>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct AffectedStopPoint {
    stop_point_ref: Value,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_references() {
        assert_eq!(parse_ref("ActIV:Line::54:LOC"), Some("54"));
        assert_eq!(parse_ref("ActIV:Line"), None);
        let trip = |reference| parse_trip_ref(reference).unwrap();
        assert_eq!(trip("ActIV:VehicleJourney::115_115B-001A_x0040__01101030:LOC"), "115_115B-001A@_01101030");
        assert_eq!(trip("ActIV:VehicleJourney::A_x005F_x005F_B_x00zz_é_x:LOC"), "A_x005F_B_x00zz_é_x");
    }
}
