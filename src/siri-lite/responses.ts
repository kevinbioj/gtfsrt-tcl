export type Siri<T> = { Siri: { ServiceDelivery: T } };

export type EstimatedTimetableResponse = {
	EstimatedTimetableDelivery: Array<{
		EstimatedJourneyVersionFrame?: Array<{
			EstimatedVehicleJourney?: Array<EstimatedVehicleJourney>;
		}>;
	}>;
};

export type EstimatedVehicleJourney = {
	RecordedAtTime: string;
	LineRef: { value: string };
	DirectionRef: { value: "inbound" | "outbound" };
	FramedVehicleJourneyRef: { DatedVehicleJourneyRef: string };
	EstimatedCalls: { EstimatedCall: Array<EstimatedCall> };
};

export type EstimatedCall = {
	StopPointRef?: { value: string };
	Order: number;
	AimedArrivalTime: string;
	ExpectedArrivalTime?: string;
	AimedDepartureTime: string;
	ExpectedDepartureTime?: string;
};

export type VehicleMonitoringResponse = {
	VehicleMonitoringDelivery: Array<{
		VehicleActivity?: Array<VehicleActivity>;
	}>;
};

export type VehicleActivity = {
	RecordedAtTime: string;
	VehicleMonitoringRef: { value: string };
	MonitoredVehicleJourney: {
		LineRef: { value: string };
		DirectionRef: { value: "inbound" | "outbound" };
		FramedVehicleJourneyRef: { DatedVehicleJourneyRef: string };
		VehicleLocation: { Longitude: number; Latitude: number };
		Occupancy?: string;
		Bearing: number;
		Delay?: string;
		/** `IN_PROGRESS`, `AT_ORIGIN`… — absent pour certains véhicules, les tramways notamment. */
		VehicleStatus?: string;
		MonitoredCall: MonitoredCall;
	};
};

export type MonitoredCall = {
	AimedDepartureTime: string;
	StopPointRef: { value: string };
	Order: number;
};

export type SituationExchangeResponse = {
	SituationExchangeDelivery: Array<{
		Situations?: {
			PtSituationElement?: Array<PtSituationElement>;
		};
	}>;
};

/**
 * Une situation du Situation Exchange de TCL. Chaque info trafic y figure en deux exemplaires, que
 * seul le texte distingue : `…_1` porte la description complète, `…_2` un titre court (cf.
 * `toAlertEntities`).
 */
export type PtSituationElement = {
	SituationNumber: { value: string };
	ValidityPeriod?: Array<{ StartTime?: string; EndTime?: string }>;
	Description?: Array<{ value: string; lang?: string }>;
	Summary?: Array<{ value: string; lang?: string }>;
	References?: {
		RelatedToRef?: Array<{ SituationNumber?: { value: string } }>;
	};
	Consequences?: {
		Consequence?: Array<{
			Affects?: {
				Networks?: {
					AffectedNetwork?: Array<{
						AffectedLine?: Array<{ LineRef: { value: string } }>;
					}>;
				};
				StopPoints?: {
					AffectedStopPoint?: Array<{ StopPointRef: { value: string } }>;
				};
			};
		}>;
	};
};
