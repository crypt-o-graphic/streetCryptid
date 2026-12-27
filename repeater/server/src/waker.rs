//! The seam that fires when a namespace gains an entry the stash can serve.
//!
//! **Nothing sends a push from here, and nothing may.** The stash knows which namespace changed, so
//! a push from this process needs a device token beside a namespace, and that pair is the join from
//! a real person to a trail (ARCHITECTURE §10). Phones are woken by a separate service on a timer
//! (`wake/`), which knows tokens and no namespaces. The APNs/FCM sender that used to live here was
//! removed with the control API's token fields. Production runs [`NoopWaker`]; the tests use a
//! recorder to see when an entry became servable.

use crate::subscriptions::{NamespaceId, PushSubscription};

/// Sends a wake-up to a set of push destinations. Implementations must not block the caller for
/// long (the replica calls this from its event loop) and must never log full tokens.
pub trait Waker: Send + Sync {
    /// Wake every `target` because `namespace` gained new entries.
    fn wake(&self, namespace: &NamespaceId, targets: &[PushSubscription]);
}

/// Does nothing. What every deployed node runs.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopWaker;

impl Waker for NoopWaker {
    fn wake(&self, _namespace: &NamespaceId, _targets: &[PushSubscription]) {}
}
