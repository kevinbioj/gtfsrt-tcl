mod feed;
mod gtfs;
mod gtfs_rt;
mod pysae;
mod realtime;
mod server;
mod siri;
mod tcl;

use std::{
    env,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context, Result};
use jiff::Timestamp;
use reqwest::Client;
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
    time::{Instant, sleep},
};

use crate::{feed::Feeds, gtfs_rt::FeedEntity, pysae::Pysae, realtime::Realtime, siri::SiriClient, tcl::TclGtfs};

const DEFAULT_PORT: u16 = 3000;
const DEFAULT_STATIC_GTFS_URL: &str = "https://gtfs.bus-tracker.fr/tcl.zip";
const GTFS_INTERVAL: Duration = Duration::from_secs(5 * 60);
const SIRI_INTERVAL: Duration = Duration::from_secs(20);
const PYSAE_INTERVAL: Duration = Duration::from_secs(10);
const SERVICE_ALERTS_INTERVAL: Duration = Duration::from_secs(60);
/// Known to be accepted by every data source (default of Node.js, used before the Rust port).
const USER_AGENT: &str = "node";

const BANNER: &str = r" ,----.,--------.,------.,---.        ,------.,--------. ,--------.,-----.,--.
'  .-./'--.  .--'|  .---'   .-',-----.|  .--. '--.  .--' '--.  .--'  .--./|  |
|  | .---.|  |   |  `--,`.  `-.'-----'|  '--'.'  |  |       |  |  |  |    |  |
'  '--'  ||  |   |  |`  .-'    |      |  |\  \   |  |       |  |  '  '--'\|  '--.
 `------' `--'   `--'   `-----'       `--' '--'  `--'       `--'   `-----'`-----'";

#[tokio::main]
async fn main() -> Result<()> {
    println!("{BANNER}");

    tokio::select! {
        result = run() => result,
        result = shutdown_signal() => result,
    }
}

async fn run() -> Result<()> {
    let credentials = env::var("API_CREDENTIALS").context("Environment variable 'API_CREDENTIALS' must be set")?;
    let static_gtfs_url = env::var("STATIC_GTFS_URL").unwrap_or_else(|_| DEFAULT_STATIC_GTFS_URL.to_owned());
    let port = match env::var("PORT") {
        Ok(port) => port.parse().with_context(|| format!("Invalid PORT '{port}'"))?,
        Err(_) => DEFAULT_PORT,
    };

    let client = Client::builder().user_agent(USER_AGENT).build()?;
    let app = Arc::new(App {
        siri: SiriClient::new(client.clone(), &credentials)?,
        siri_realtime: Mutex::default(),
        pysae: Pysae::new(client.clone()),
        service_alerts: Mutex::default(),
        tcl_gtfs: TclGtfs::new(client, static_gtfs_url),
        feeds: Mutex::new(Arc::new(Feeds::build(Realtime::default(), Vec::new())?)),
    });

    tokio::spawn(repeat_every(SIRI_INTERVAL, "SIRI Lite realtime", app.clone(), App::refresh_siri));
    // The other sources get translated with the GTFS: it comes first, and the feeds are only served once complete
    repeat_every(GTFS_INTERVAL, "static GTFS", app.clone(), App::refresh_gtfs).await;
    tokio::spawn(repeat_every(SERVICE_ALERTS_INTERVAL, "service alerts", app.clone(), App::refresh_service_alerts));
    repeat_every(PYSAE_INTERVAL, "Pysae realtime", app.clone(), App::refresh_pysae).await;

    let listener = TcpListener::bind(("0.0.0.0", port)).await.with_context(|| format!("Unable to bind port {port}"))?;
    println!("|> Listening on :{port}");
    axum::serve(listener, server::router(app)).await?;
    Ok(())
}

/// Runs `task`, then again every `interval` in the background, without ever overlapping: a run that takes too long is
/// followed by a pause of a quarter of the interval, to spare the source. A failure, panics included, is reported and does
/// not prevent the next runs. Resolves after the first run.
async fn repeat_every<F>(interval: Duration, name: &'static str, app: Arc<App>, task: fn(Arc<App>) -> F)
where
    F: Future<Output = Result<()>> + Send + 'static,
{
    let run = async move |app: Arc<App>| {
        let started_at = Instant::now();
        if let Err(error) = tokio::spawn(task(app)).await.map_err(Into::into).flatten() {
            eprintln!("✘ Unable to update {name}, keeping the previous state: {error:#}");
        }
        interval.saturating_sub(started_at.elapsed()).max(interval / 4)
    };

    let mut pause = run(app.clone()).await;
    tokio::spawn(async move {
        loop {
            sleep(pause).await;
            pause = run(app.clone()).await;
        }
    });
}

pub struct App {
    siri: SiriClient,
    siri_realtime: Mutex<Realtime>,
    pysae: Pysae,
    service_alerts: Mutex<Vec<FeedEntity>>,
    tcl_gtfs: TclGtfs,
    feeds: Mutex<Arc<Feeds>>,
}

impl App {
    /// Last published feeds.
    pub fn feeds(&self) -> Arc<Feeds> {
        self.feeds.lock().unwrap().clone()
    }

    async fn refresh_gtfs(self: Arc<Self>) -> Result<()> {
        self.pysae.refresh_gtfs().await;
        self.tcl_gtfs.refresh(self.pysae.tcl_line_names()).await
    }

    async fn refresh_siri(self: Arc<Self>) -> Result<()> {
        let batch = siri::realtime::fetch_batch(&self.siri).await?;
        batch.apply(&mut self.siri_realtime.lock().unwrap(), now());
        self.publish()
    }

    async fn refresh_pysae(self: Arc<Self>) -> Result<()> {
        if let Some(gtfs) = self.tcl_gtfs.current() {
            self.pysae.refresh_realtime(&gtfs).await;
        }
        self.publish()
    }

    async fn refresh_service_alerts(self: Arc<Self>) -> Result<()> {
        let Some(gtfs) = self.tcl_gtfs.current() else {
            return Ok(());
        };
        let alerts = siri::alerts::fetch_alerts(&self.siri, &gtfs).await?;
        *self.service_alerts.lock().unwrap() = alerts;
        self.publish()
    }

    fn publish(&self) -> Result<()> {
        // Held throughout, so that concurrent publications do not overwrite a feed with an older one
        let mut feeds = self.feeds.lock().unwrap();

        let mut realtime = {
            let mut siri_realtime = self.siri_realtime.lock().unwrap();
            siri_realtime.drop_expired(now());
            siri_realtime.clone()
        };
        // Pysae prevails: SIRI Lite only has the schedule of the lines it tracks
        realtime.overlay(self.pysae.snapshot());
        let service_alerts = self.service_alerts.lock().unwrap().clone();

        *feeds = Arc::new(Feeds::build(realtime, service_alerts)?);
        Ok(())
    }
}

/// Resolves on SIGINT or SIGTERM. Explicit handlers are needed as the process is PID 1 in its container.
async fn shutdown_signal() -> Result<()> {
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    tokio::select! {
        _ = interrupt.recv() => {}
        _ = terminate.recv() => {}
    }
    Ok(())
}

/// Current Unix timestamp, in seconds.
pub fn now() -> i64 {
    Timestamp::now().as_second()
}
