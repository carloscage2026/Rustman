//! The HTTP engine shared by manual sends, runs and load tests: reqwest on
//! the extension's own tokio runtime, cookie jars, redirects followed hop by
//! hop, bodies decoded with their headers kept as sent, and DNS / connect /
//! first-byte / download timings.

mod cookies;
mod decode;
pub mod js;
mod runtime;
mod timing;
mod transport;

#[cfg(test)]
mod tests;
