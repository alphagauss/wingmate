use serde::{Deserialize, Serialize};
use std::net::Ipv4Addr;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind {
    Wifi,
    Ethernet,
    Bridge,
    Bond,
    Vlan,
    #[default]
    Unknown,
    Vpn,
    Virtual,
    Wsl,
    HyperV,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct Interface {
    pub address: Ipv4Addr,
    pub name: String,
    pub kind: Kind,
}

pub(crate) fn usable(address: Ipv4Addr) -> bool {
    !address.is_loopback()
        && !address.is_unspecified()
        && !address.is_multicast()
        && !address.is_broadcast()
}

pub(crate) fn candidates(interfaces: &[Interface]) -> Vec<Interface> {
    let mut interfaces: Vec<_> = interfaces
        .iter()
        .filter(|interface| {
            let [first, second, ..] = interface.address.octets();
            interface.address.is_private()
                || (interface.kind == Kind::Vpn && first == 100 && (64..=127).contains(&second))
        })
        .cloned()
        .collect();
    // Deduplicate by address and keep the best description for a shared address.
    interfaces.sort_unstable_by_key(|interface| (interface.address, interface.kind));
    interfaces.dedup_by_key(|interface| interface.address);
    interfaces.sort_unstable_by_key(|interface| (interface.kind, interface.address));
    interfaces
}

#[cfg(not(target_os = "android"))]
pub(crate) fn interfaces() -> std::io::Result<Vec<Interface>> {
    use if_addrs::IfAddr;

    let interfaces = if_addrs::get_if_addrs()?;
    #[cfg(target_os = "macos")]
    let descriptions = macos_interfaces();
    Ok(interfaces
        .into_iter()
        .filter(|interface| interface.is_oper_up())
        .filter_map(|interface| {
            let IfAddr::V4(ref address) = interface.addr else {
                return None;
            };
            if !usable(address.ip) {
                return None;
            }
            #[cfg(target_os = "macos")]
            let (name, kind) = descriptions
                .get(&interface.name)
                .cloned()
                .unwrap_or_else(|| {
                    let kind = if interface.name.starts_with("utun") {
                        Kind::Vpn
                    } else {
                        Kind::Unknown
                    };
                    (interface.name.clone(), kind)
                });
            #[cfg(not(target_os = "macos"))]
            let (name, kind) = (interface.name.clone(), interface_kind(&interface));
            Some(Interface {
                address: address.ip,
                name,
                kind,
            })
        })
        .collect())
}

#[cfg(windows)]
fn interface_kind(interface: &if_addrs::Interface) -> Kind {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetIfEntry2, IF_TYPE_ETHERNET_CSMACD, IF_TYPE_IEEE80211, IF_TYPE_PPP, IF_TYPE_TUNNEL,
        MIB_IF_ROW2,
    };

    let Some(index) = interface.index else {
        return Kind::Unknown;
    };
    let mut row = MIB_IF_ROW2 {
        InterfaceIndex: index,
        ..Default::default()
    };
    if unsafe { GetIfEntry2(&mut row) } != 0 {
        return Kind::Unknown;
    }
    let description = String::from_utf16_lossy(&row.Description).to_ascii_lowercase();
    let hardware = row.InterfaceAndOperStatusFlags._bitfield & 1 != 0;
    if description.contains("hyper-v") {
        if interface.name.contains("WSL") {
            Kind::Wsl
        } else {
            Kind::HyperV
        }
    } else {
        match row.Type {
            IF_TYPE_IEEE80211 => Kind::Wifi,
            IF_TYPE_TUNNEL | IF_TYPE_PPP => Kind::Vpn,
            IF_TYPE_ETHERNET_CSMACD if hardware => Kind::Ethernet,
            _ if interface.is_p2p
                || description.contains("tunnel")
                || description.contains("wireguard") =>
            {
                Kind::Vpn
            }
            _ if !hardware => Kind::Virtual,
            _ => Kind::Unknown,
        }
    }
}

#[cfg(target_os = "linux")]
fn interface_kind(interface: &if_addrs::Interface) -> Kind {
    use std::{fs, path::Path};

    let device = Path::new("/sys/class/net").join(&interface.name);
    if device.join("phy80211").exists() || device.join("wireless").exists() {
        Kind::Wifi
    } else if device.join("bridge").is_dir() {
        Kind::Bridge
    } else if device.join("bonding").is_dir() {
        Kind::Bond
    } else if Path::new("/proc/net/vlan").join(&interface.name).is_file() {
        Kind::Vlan
    } else if interface.is_p2p || device.join("tun_flags").exists() {
        Kind::Vpn
    } else if device.join("device").exists()
        && fs::read_to_string(device.join("type")).is_ok_and(|kind| kind.trim() == "1")
    {
        Kind::Ethernet
    } else if fs::canonicalize(device).is_ok_and(|path| path.starts_with("/sys/devices/virtual")) {
        Kind::Virtual
    } else {
        Kind::Unknown
    }
}

#[cfg(target_os = "macos")]
fn macos_interfaces() -> std::collections::HashMap<String, (String, Kind)> {
    use system_configuration::network_configuration::{get_interfaces, SCNetworkInterfaceType::*};

    get_interfaces()
        .iter()
        .filter_map(|interface| {
            let bsd = interface.bsd_name()?.to_string();
            let kind = match interface.interface_type() {
                Some(IEEE80211) => Kind::Wifi,
                Some(Ethernet) => Kind::Ethernet,
                Some(Bridge) => Kind::Bridge,
                Some(Bond) => Kind::Bond,
                Some(VLAN) => Kind::Vlan,
                Some(IPSec | L2TP | PPP | PPTP) => Kind::Vpn,
                _ if bsd.starts_with("utun") => Kind::Vpn,
                _ => Kind::Unknown,
            };
            let name = interface
                .display_name()
                .map_or_else(|| bsd.clone(), |name| name.to_string());
            Some((bsd, (name, kind)))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lan_addresses_precede_virtual_networks_without_discarding_them() {
        let wlan = Ipv4Addr::new(192, 168, 41, 113);
        let wsl = Ipv4Addr::new(172, 21, 224, 1);
        let input =
            [(wsl, Kind::Wsl), (wlan, Kind::Unknown), (wlan, Kind::Wifi)].map(|(address, kind)| {
                Interface {
                    address,
                    name: String::new(),
                    kind,
                }
            });
        let result: Vec<_> = candidates(&input)
            .into_iter()
            .map(|i| (i.address, i.kind))
            .collect();
        assert_eq!(result, [(wlan, Kind::Wifi), (wsl, Kind::Wsl)]);
    }
}
