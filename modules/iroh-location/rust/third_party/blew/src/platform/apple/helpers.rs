//! Shared helpers for Apple platform backends.

use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2_core_bluetooth::CBUUID;
use objc2_foundation::NSString;
use uuid::Uuid;

use crate::types::DeviceId;

/// Where a turn runs: a manager's serial queue, which its delegate runs on too.
///
/// Code issued in a turn is ordered against every delegate callback, which is
/// how a backend orders a command against the state those callbacks change.
/// Don't get that ordering from a lock the delegate queue also takes, held
/// across a CoreBluetooth call instead: CoreBluetooth waiting on its own queue
/// would deadlock.
pub(crate) trait TurnQueue {
    fn run(&self, turn: Box<dyn FnOnce() + Send>);
}

impl TurnQueue for DispatchQueue {
    fn run(&self, turn: Box<dyn FnOnce() + Send>) {
        self.exec_async(turn);
    }
}

/// Wraps `Retained<T>` to assert `Send + Sync`.
///
/// # Safety
/// CoreBluetooth is documented thread-safe on macOS 10.15+ / iOS 13+.
pub(crate) struct ObjcSend<T: objc2::Message>(pub(crate) Retained<T>);

// SAFETY: CoreBluetooth is thread-safe on macOS 10.15+ / iOS 13+.
unsafe impl<T: objc2::Message> Send for ObjcSend<T> {}
unsafe impl<T: objc2::Message> Sync for ObjcSend<T> {}

impl<T: objc2::Message> std::ops::Deref for ObjcSend<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0
    }
}

/// Retain an ObjC reference, wrapping in `ObjcSend`.
///
/// # Safety
/// The pointer must be non-null and point to a valid ObjC object.
pub(crate) unsafe fn retain_send<T: objc2::Message>(obj: &T) -> ObjcSend<T> {
    ObjcSend(unsafe { Retained::retain(std::ptr::from_ref::<T>(obj).cast_mut()).expect("retain") })
}

/// The Bluetooth Base UUID, `00000000-0000-1000-8000-00805F9B34FB`: a 16- or 32-bit UUID is this
/// with its first four bytes filled in.
const BASE_UUID: u128 = 0x0000_0000_0000_1000_8000_0080_5F9B_34FB;

/// `uuid` as CoreBluetooth takes it, in the short form when it has one.
///
/// CoreBluetooth compares the two forms as equal but does not shorten the long one: a `CBUUID`
/// made from `0000B09B-0000-1000-8000-00805F9B34FB` holds 16 bytes. In an advertisement that is
/// the difference between 4 bytes and 18 of the 28 an app gets, and whatever does not fit moves to
/// the overflow area, which only an Apple device scanning for that exact UUID can see.
pub(crate) fn uuid_to_cbuuid(uuid: Uuid) -> Retained<CBUUID> {
    unsafe { CBUUID::UUIDWithString(&NSString::from_str(&cbuuid_string(uuid))) }
}

fn cbuuid_string(uuid: Uuid) -> String {
    let value = uuid.as_u128();
    let short = (value >> 96) as u32;
    if value & (u128::MAX >> 32) != BASE_UUID {
        uuid.to_string()
    } else if let Ok(short) = u16::try_from(short) {
        format!("{short:04X}")
    } else {
        format!("{short:08X}")
    }
}

/// The full form of a `CBUUID`, which prints a 16- or 32-bit UUID as its 4 or 8 digits.
pub(crate) fn cbuuid_to_uuid(cb: &CBUUID) -> Option<Uuid> {
    uuid_from_cbuuid_string(&unsafe { cb.UUIDString() }.to_string())
}

fn uuid_from_cbuuid_string(text: &str) -> Option<Uuid> {
    if matches!(text.len(), 4 | 8) {
        let short = u32::from_str_radix(text, 16).ok()?;
        return Some(Uuid::from_u128(u128::from(short) << 96 | BASE_UUID));
    }
    text.parse().ok()
}

pub(crate) fn peripheral_device_id(p: &objc2_core_bluetooth::CBPeripheral) -> DeviceId {
    DeviceId(unsafe { p.identifier().UUIDString() }.to_string())
}

pub(crate) fn central_device_id(c: &objc2_core_bluetooth::CBCentral) -> DeviceId {
    DeviceId(unsafe { c.identifier().UUIDString() }.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::uuid;

    /// What an advertisement is charged for: the bytes the `CBUUID` holds, not how it prints.
    fn encoded_len(uuid: Uuid) -> usize {
        unsafe { uuid_to_cbuuid(uuid).data() }.len()
    }

    #[test]
    fn a_short_uuid_is_encoded_short_and_reads_back_whole() {
        for (uuid, len) in [
            (uuid!("0000b09b-0000-1000-8000-00805f9b34fb"), 2),
            (uuid!("1234b09b-0000-1000-8000-00805f9b34fb"), 4),
            (uuid!("69726f00-4d6e-c787-9de1-91ef0dcb95a6"), 16),
        ] {
            assert_eq!(encoded_len(uuid), len, "{uuid}");
            assert_eq!(cbuuid_to_uuid(&uuid_to_cbuuid(uuid)), Some(uuid));
        }
    }
}
