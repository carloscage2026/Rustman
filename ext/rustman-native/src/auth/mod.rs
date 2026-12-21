//! Request signing: HTTP Digest, AWS SigV4, Hawk, OAuth 1.0a and JWT.

pub mod digest;
pub mod dynamic;
pub mod hawk;
pub mod js;
pub mod jwt;
pub mod keys;
pub mod loopback;
pub mod oauth1;
pub mod sigv4;
pub mod util;

#[cfg(test)]
mod tests;
