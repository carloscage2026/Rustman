//! The HTTP engine shared by manual sends, runs and load tests: reqwest on
//! the extension's own tokio runtime, cookie jars, redirects followed hop by
//! hop, bodies decoded with their headers kept as sent, and DNS / connect /
//! first-byte / download timings.

pub(crate) mod cookies;
mod decode;
pub mod js;
pub(crate) mod runtime;
mod timing;
pub(crate) mod transport;

#[cfg(test)]
mod tests;
