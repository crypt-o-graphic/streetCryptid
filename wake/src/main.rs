//! `streetcryptid-wake`: see the crate docs and README.md for what it is and the environment it
//! reads.

use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result};
use streetcryptid_wake::apns::{Apns, ApnsConfig};
use streetcryptid_wake::store::Store;
use streetcryptid_wake::{now, router, unhex, Service, DEFAULT_BACKGROUND_EVERY, DEFAULT_PERIOD};

fn var(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

fn required(name: &str) -> Result<String> {
    var(name).with_context(|| format!("{name} is not set"))
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let key: [u8; 32] = unhex(&required("WAKE_KEY")?)
        .and_then(|k| k.try_into().ok())
        .context("WAKE_KEY must be 64 hex characters (openssl rand -hex 32)")?;
    let dir = PathBuf::from(var("WAKE_DATA_DIR").unwrap_or_else(|| "/var/lib/wake".into()));
    let apns = Apns::new(ApnsConfig {
        base_url: var("APNS_URL").unwrap_or_else(|| "https://api.push.apple.com".into()),
        topic: required("APNS_TOPIC")?,
        team_id: required("APNS_TEAM_ID")?,
        key_id: required("APNS_KEY_ID")?,
        key_pem: required("APNS_KEY")?,
    })?;
    let period = match var("WAKE_PERIOD_MINUTES") {
        Some(v) => 60 * v.parse::<u64>().context("WAKE_PERIOD_MINUTES")?,
        None => DEFAULT_PERIOD,
    };
    let background_every = match var("WAKE_BACKGROUND_EVERY") {
        Some(v) => v.parse::<u64>().context("WAKE_BACKGROUND_EVERY")?,
        None => DEFAULT_BACKGROUND_EVERY,
    };
    let psk = var("WAKE_PSK");
    if psk.is_none() {
        tracing::warn!("WAKE_PSK is not set: anyone can register tokens");
    }
    let port: u16 = var("PORT")
        .map_or(Ok(8788), |p| p.parse())
        .context("PORT")?;

    let service = Service::new(
        Store::open(&dir, &key)?,
        apns,
        period,
        background_every,
        psk,
    );
    tracing::info!(registered = service.registered(), port, "wake service up");

    let clock = service.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_secs(5));
        loop {
            every.tick().await;
            if let Err(err) = clock.tick(now()).await {
                tracing::error!("tick: {err:#}");
            }
            if let Err(err) = clock.save() {
                tracing::error!("saving tokens: {err:#}");
            }
        }
    });

    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await?;
    axum::serve(listener, router(service.clone()))
        .with_graceful_shutdown(shutdown())
        .await?;
    service.save()
}

async fn shutdown() {
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .expect("installing the SIGTERM handler");
    tokio::select! {
        _ = term.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}
