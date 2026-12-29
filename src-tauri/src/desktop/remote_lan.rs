use super::{authorized, client, probe, target, Desktop, Identity};
use anyhow::{ensure, Result};
use futures_util::{stream, StreamExt};
use std::{collections::HashSet, net::Ipv4Addr, ops::Range, time::Duration};
use tauri::{Url, Webview};
use wingmate_launcher::{
    service::{DEV_WEB_PORTS, WEB_PORTS},
    IS_DEV,
};

const PROBE_TIMEOUT: Duration = Duration::from_millis(600);
const PARALLEL_PROBES: usize = 128;

pub(super) fn ports() -> impl Iterator<Item = u16> {
    WEB_PORTS
        .iter()
        .copied()
        .chain(DEV_WEB_PORTS.iter().copied().filter(|_| IS_DEV))
}

pub(super) fn alternatives(url: &Url) -> impl Iterator<Item = Url> + '_ {
    let current = url.port_or_known_default();
    ports().filter_map(move |port| {
        if current == Some(port) || !is_lan_ip(url.host_str()?.parse().ok()?) {
            return None;
        }
        let mut next = url.clone();
        next.set_port(Some(port)).ok()?;
        Some(next)
    })
}

pub(super) fn is_lan_ip(ip: Ipv4Addr) -> bool {
    let [first, second, ..] = ip.octets();
    ip.is_private() || first == 100 && (64..=127).contains(&second)
}

fn subnet_blocks(ip: Ipv4Addr, netmask: Ipv4Addr) -> Vec<Range<u32>> {
    let prefix = u32::from(netmask).count_ones().max(20);
    if prefix == 32 {
        return Vec::new();
    }
    let ip = u32::from(ip);
    let size = 1 << (32 - prefix);
    let base = ip & !(size - 1);
    let edge = u32::from(prefix < 31);
    let mut blocks: Vec<_> = (0..size.div_ceil(256)).collect();
    blocks.sort_by_key(|block| block.abs_diff((ip - base) / 256));
    blocks
        .into_iter()
        .map(|block| {
            (base + edge).max(base + block * 256)
                ..(base + size - edge).min(base + (block + 1) * 256)
        })
        .collect()
}

pub(super) async fn scan(
    webview: &Webview,
    desktop: &Desktop,
    saved: Vec<String>,
    scan: u32,
    instance: Option<&str>,
) -> Result<bool> {
    let client = client(true)?;
    let origin = webview.url()?.origin().ascii_serialization();
    let guard = if instance.is_some() {
        format!("if (location.origin === {}) ", serde_json::json!(origin))
    } else {
        String::new()
    };
    let mut local = HashSet::new();
    let mut subnets = Vec::new();
    for interface in if_addrs::get_if_addrs()?
        .into_iter()
        .filter(|interface| interface.is_oper_up())
    {
        if let if_addrs::IfAddr::V4(address) = interface.addr {
            local.insert(address.ip);
            if address.ip.is_private() && !interface.is_p2p {
                subnets.push(subnet_blocks(address.ip, address.netmask));
            }
        }
    }

    let mut checked = HashSet::new();
    let saved = saved
        .iter()
        .take(20)
        .filter_map(|link| target(link).ok())
        .filter(|url| {
            url.query().is_none()
                && url.scheme() == "http"
                && url
                    .host_str()
                    .and_then(|host| host.parse::<Ipv4Addr>().ok())
                    .is_some_and(|ip| is_lan_ip(ip) && !local.contains(&ip))
        })
        .filter(|url| checked.insert(url.clone()))
        .collect::<Vec<_>>();
    let mut candidates = Vec::new();
    let blocks = subnets.iter().map(Vec::len).max().unwrap_or(0);
    ensure!(blocks > 0 || !saved.is_empty(), "未连接到可搜索的局域网");
    for port in ports() {
        for block in 0..blocks {
            for offset in 0..256 {
                for addresses in subnets.iter().filter_map(|subnet| subnet.get(block)) {
                    let address = addresses.start + offset;
                    if address >= addresses.end {
                        continue;
                    }
                    let ip = Ipv4Addr::from(address);
                    if !local.contains(&ip) {
                        let url = Url::parse(&format!("http://{ip}:{port}/"))?;
                        if checked.insert(url.clone()) {
                            candidates.push(url);
                        }
                    }
                }
            }
        }
    }

    let client = &client;
    let search = |urls: Vec<Url>| {
        stream::iter(urls)
            .map(|url| async move {
                let identity = probe(client, &url, PROBE_TIMEOUT).await?;
                (identity.transport == "lan").then_some((url, identity))
            })
            .buffer_unordered(PARALLEL_PROBES)
    };

    let publish = |url: Url, identity: Identity, paired: bool| -> Result<()> {
        authorized(webview, desktop, instance).map_err(anyhow::Error::msg)?;
        let found = serde_json::json!({
            "origin": url.origin().ascii_serialization(),
            "name": identity.name,
            "host_id": identity.host_id,
            "password": identity.password,
            "paired": paired,
        });
        webview.eval(format!("{guard}window.wingmateLanHost?.({scan}, {found})"))?;
        Ok(())
    };
    let batches =
        saved.len().div_ceil(PARALLEL_PROBES) + candidates.len().div_ceil(PARALLEL_PROBES);
    let budget =
        (PROBE_TIMEOUT * batches as u32).clamp(Duration::from_secs(16), Duration::from_secs(120));
    let mut probes = search(saved)
        .chain(search(candidates))
        .filter_map(std::future::ready);
    let deadline = tokio::time::sleep(budget);
    tokio::pin!(deadline);
    let mut published = HashSet::new();
    loop {
        tokio::select! {
            _ = &mut deadline => return Ok(true),
            next = probes.next() => match next {
                Some((url, identity)) => {
                    if published.insert(identity.host_id.clone()) {
                        let paired = matches!(
                            super::verified_session(webview, desktop, client, &url, &identity, Some(Duration::from_millis(950))).await,
                            Ok(Some(_))
                        );
                        publish(url, identity, paired)?;
                    }
                }
                None => return Ok(false),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_the_actual_subnet_including_nearby_octets() {
        let blocks = subnet_blocks(
            Ipv4Addr::new(192, 168, 42, 8),
            Ipv4Addr::new(255, 255, 240, 0),
        );
        assert!(blocks[0].contains(&u32::from(Ipv4Addr::new(192, 168, 42, 113))));
        assert!(blocks[1].contains(&u32::from(Ipv4Addr::new(192, 168, 41, 113))));
        assert_eq!(blocks.iter().map(|block| block.len()).sum::<usize>(), 4094);
    }
}
