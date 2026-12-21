if (process.env.API_CREDENTIALS === undefined) {
	throw new Error("Environment variable 'API_CREDENTIALS' must be set!");
}

export const PORT = +(process.env.PORT ?? 3000);
export const SIRI_LITE_API_KEY = btoa(process.env.API_CREDENTIALS);
export const STATIC_GTFS_URL = process.env.STATIC_GTFS_URL ?? "https://gtfs.bus-tracker.fr/tcl.zip";
