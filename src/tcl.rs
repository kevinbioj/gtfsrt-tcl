//! Keeps the static GTFS of TCL up to date.
//!
//! The realtime data of Pysae gets translated to its trips and stops, and the service alerts cite its routes. The trips
//! and vehicles of SIRI Lite already refer to it.

use std::{
    collections::BTreeSet,
    io::Cursor,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Result, bail};
use reqwest::{
    Client, Response,
    header::{ETAG, LAST_MODIFIED},
};

use crate::gtfs::Gtfs;

const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);
const CHECK_TIMEOUT: Duration = Duration::from_secs(20);

pub struct TclGtfs {
    client: Client,
    url: String,
    /// `None` as long as no load succeeded.
    loaded: Mutex<Option<Loaded>>,
}

struct Loaded {
    gtfs: Arc<Gtfs>,
    signature: Option<String>,
    line_names: BTreeSet<String>,
}

impl TclGtfs {
    pub fn new(client: Client, url: String) -> Self {
        Self { client, url, loaded: Mutex::default() }
    }

    pub fn current(&self) -> Option<Arc<Gtfs>> {
        self.loaded.lock().unwrap().as_ref().map(|loaded| loaded.gtfs.clone())
    }

    /// Reloads the GTFS if its published version changed, or if `line_names`, the names of the lines whose trips are
    /// needed, did.
    pub async fn refresh(&self, line_names: BTreeSet<String>) -> Result<()> {
        let loaded_signature = {
            let loaded = self.loaded.lock().unwrap();
            loaded.as_ref().filter(|loaded| loaded.line_names == line_names).map(|loaded| loaded.signature.clone())
        };
        if let Some(loaded_signature) = loaded_signature {
            let published = self.fetch_signature().await?;
            if published.is_none() || published == loaded_signature {
                return Ok(());
            }
        }

        let response = self.client.get(&self.url).timeout(DOWNLOAD_TIMEOUT).send().await?;
        if !response.status().is_success() {
            bail!("Unable to fetch the TCL GTFS (HTTP {})", response.status().as_u16());
        }
        let signature = signature_of(&response);
        let archive = response.bytes().await?;

        // Reading millions of stop times would hold the async runtime
        let (gtfs, line_names) = tokio::task::spawn_blocking(move || {
            Gtfs::from_zip(Cursor::new(archive), |route| line_names.contains(&route.name))
                .map(|gtfs| (gtfs, line_names))
        })
        .await??;

        println!("✓ TCL GTFS: loaded {} routes and {} trips.", gtfs.routes.len(), gtfs.trips.len());
        *self.loaded.lock().unwrap() = Some(Loaded { gtfs: Arc::new(gtfs), signature, line_names });
        Ok(())
    }

    async fn fetch_signature(&self) -> Result<Option<String>> {
        let response = self.client.head(&self.url).timeout(CHECK_TIMEOUT).send().await?;
        if !response.status().is_success() {
            bail!("Unable to check the TCL GTFS version (HTTP {})", response.status().as_u16());
        }
        Ok(signature_of(&response))
    }
}

/// Published version of the GTFS, if any header tells it.
fn signature_of(response: &Response) -> Option<String> {
    let header = |name| Some(response.headers().get(name)?.to_str().ok()?.to_owned());
    header(ETAG).or_else(|| header(LAST_MODIFIED))
}
