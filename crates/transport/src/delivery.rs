//! Notification delivery bookkeeping (K6, K12): the bounded queue of
//! notification records waiting for the application, and the one batch in
//! delivery until the application acknowledges it. This module performs no
//! I/O and runs no callbacks.

use crate::subscription::TokenId;
use crate::wire::Notification;
use std::collections::VecDeque;

/// Undelivered records, the batch in delivery included (K6).
pub const MAX_PENDING_NOTIFICATIONS: usize = 512;
/// Charged bytes of those records (K6).
pub const MAX_PENDING_NOTIFICATION_BYTES: usize = 4 << 20;
/// Records in one batch (K6).
pub const MAX_BATCH_RECORDS: usize = 64;
/// Charged bytes in one batch (K6).
pub const MAX_BATCH_BYTES: usize = 1 << 20;

/// One received notification for the tokens eligible at receipt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationRecord {
    /// Eligible tokens in admission order, never empty.
    pub recipients: Vec<TokenId>,
    /// PC receipt time, milliseconds since the Unix epoch.
    pub received_at_ms: i64,
    /// PC receipt time on the monotonic clock: milliseconds since the
    /// connection the record was received on was set up, once opening it had
    /// identified the unit and before its reader started. The difference
    /// between two records of one connection is the time between their
    /// receipts, whatever the system clock did meanwhile; records of different
    /// connections are not compared. `Connection::monotonic_now_ms` reads now
    /// on the same clock.
    pub received_monotonic_ms: u64,
    pub payload: Notification,
}

/// Identifies one delivered batch of one connection; only its own
/// acknowledgment releases it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct BatchTicket {
    generation: u64,
    sequence: u64,
}

/// Records handed to the application together, in receive order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationBatch {
    /// The connection generation the records were received on.
    pub generation: u64,
    pub ticket: BatchTicket,
    pub records: Vec<NotificationRecord>,
}

/// A record that does not fit the delivery budget: the connection must end
/// with `notification_overflow` (K6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Overflow;

#[derive(Debug)]
struct InDelivery {
    ticket: BatchTicket,
    records: usize,
    bytes: usize,
}

/// The pending records of one connection and its batch in delivery.
#[derive(Debug)]
pub struct Queue {
    generation: u64,
    pending: VecDeque<(NotificationRecord, usize)>,
    pending_bytes: usize,
    in_delivery: Option<InDelivery>,
    next_ticket: u64,
    /// Records queued so far, and records acknowledged so far (K12). The
    /// queue is in receive order, so the first `adopted` of the first
    /// `accepted` records are exactly the adopted ones.
    accepted: u64,
    adopted: u64,
}

impl Queue {
    /// The queue of the connection with `generation`, which its batches and
    /// tickets carry.
    pub fn new(generation: u64) -> Self {
        Queue {
            generation,
            pending: VecDeque::new(),
            pending_bytes: 0,
            in_delivery: None,
            next_ticket: 0,
            accepted: 0,
            adopted: 0,
        }
    }

    /// Queues `record`, charged `bytes` (its originating frame's length),
    /// unless it would take the records or bytes past their limits.
    pub fn push(&mut self, record: NotificationRecord, bytes: usize) -> Result<(), Overflow> {
        if !self.fits(bytes) {
            return Err(Overflow);
        }
        self.pending.push_back((record, bytes));
        self.pending_bytes += bytes;
        self.accepted += 1;
        Ok(())
    }

    /// Whether one more record charged `bytes` stays within the records and
    /// bytes limits.
    pub fn fits(&self, bytes: usize) -> bool {
        let (records, charged) = self.retained();
        records < MAX_PENDING_NOTIFICATIONS && charged + bytes <= MAX_PENDING_NOTIFICATION_BYTES
    }

    /// Records and charged bytes retained, the batch in delivery included.
    pub fn retained(&self) -> (usize, usize) {
        let (records, bytes) = self
            .in_delivery
            .as_ref()
            .map_or((0, 0), |batch| (batch.records, batch.bytes));
        (records + self.pending.len(), bytes + self.pending_bytes)
    }

    /// The next batch, when none is in delivery and records are pending: the
    /// oldest records up to [`MAX_BATCH_RECORDS`] and [`MAX_BATCH_BYTES`]
    /// (at least one record). They stay charged until [`Queue::adopt`].
    pub fn next_batch(&mut self) -> Option<NotificationBatch> {
        if self.in_delivery.is_some() || self.pending.is_empty() {
            return None;
        }
        let mut records = Vec::new();
        let mut bytes = 0;
        while let Some((_, size)) = self.pending.front() {
            let full = records.len() == MAX_BATCH_RECORDS
                || (!records.is_empty() && bytes + size > MAX_BATCH_BYTES);
            if full {
                break;
            }
            let (record, size) = self.pending.pop_front().expect("checked above");
            self.pending_bytes -= size;
            bytes += size;
            records.push(record);
        }
        self.next_ticket += 1;
        let ticket = BatchTicket {
            generation: self.generation,
            sequence: self.next_ticket,
        };
        self.in_delivery = Some(InDelivery {
            ticket,
            records: records.len(),
            bytes,
        });
        Some(NotificationBatch {
            generation: self.generation,
            ticket,
            records,
        })
    }

    /// Acknowledges the batch in delivery. A ticket that is not the one in
    /// delivery (stale or repeated) changes nothing and returns false.
    pub fn adopt(&mut self, ticket: BatchTicket) -> bool {
        match &self.in_delivery {
            Some(batch) if batch.ticket == ticket => {
                self.adopted += batch.records as u64;
                self.in_delivery = None;
                true
            }
            _ => false,
        }
    }

    /// Records queued so far on this connection: the receive cutoff of a
    /// reply received now (K12).
    pub fn accepted(&self) -> u64 {
        self.accepted
    }

    /// Whether every record queued before `cutoff` was taken has been
    /// acknowledged.
    pub fn has_adopted(&self, cutoff: u64) -> bool {
        self.adopted >= cutoff
    }

    /// Records acknowledged so far.
    pub fn adopted(&self) -> u64 {
        self.adopted
    }

    pub fn is_idle(&self) -> bool {
        self.in_delivery.is_none() && self.pending.is_empty()
    }
}

#[cfg(test)]
mod tests;
