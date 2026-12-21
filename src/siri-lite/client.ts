import { SIRI_LITE_API_KEY } from "../config.js";
import type {
	EstimatedTimetableResponse,
	EstimatedVehicleJourney,
	PtSituationElement,
	Siri,
	SituationExchangeResponse,
	VehicleActivity,
	VehicleMonitoringResponse,
} from "./responses.js";

const API_URL = "https://data.grandlyon.com/siri-lite/2.0";
const FETCH_TIMEOUT = 30_000;

export async function fetchEstimatedJourneys(): Promise<EstimatedVehicleJourney[]> {
	const { EstimatedTimetableDelivery } = await fetchService<EstimatedTimetableResponse>("estimated-timetables");
	return EstimatedTimetableDelivery.flatMap(
		({ EstimatedJourneyVersionFrame }) => EstimatedJourneyVersionFrame ?? [],
	).flatMap(({ EstimatedVehicleJourney }) => EstimatedVehicleJourney ?? []);
}

export async function fetchVehicleActivities(): Promise<VehicleActivity[]> {
	const { VehicleMonitoringDelivery } = await fetchService<VehicleMonitoringResponse>("vehicle-monitoring");
	return VehicleMonitoringDelivery.flatMap(({ VehicleActivity }) => VehicleActivity ?? []);
}

export async function fetchSituations(): Promise<PtSituationElement[]> {
	const { SituationExchangeDelivery } = await fetchService<SituationExchangeResponse>("situation-exchange");
	return SituationExchangeDelivery.flatMap(({ Situations }) => Situations?.PtSituationElement ?? []);
}

async function fetchService<T>(service: string): Promise<T> {
	const response = await fetch(`${API_URL}/${service}.json`, {
		headers: { Authorization: `Basic ${SIRI_LITE_API_KEY}` },
		signal: AbortSignal.timeout(FETCH_TIMEOUT),
	});
	if (!response.ok) throw new Error(`Unable to fetch SIRI Lite ${service} (HTTP ${response.status}).`);

	const payload = (await response.json()) as Siri<T>;
	return payload.Siri.ServiceDelivery;
}
