use std::sync::{OnceLock, mpsc};
use std::thread;

use futures_channel::oneshot;

use crate::db::ConnectionRegistry;
use crate::error::{DbError, DbResult};

type Job = Box<dyn FnOnce(&mut ConnectionRegistry) + Send + 'static>;

static ACTOR_TX: OnceLock<mpsc::Sender<Job>> = OnceLock::new();

fn sender() -> &'static mpsc::Sender<Job> {
    ACTOR_TX.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<Job>();
        thread::Builder::new()
            .name("rustman-sqlite-actor".to_string())
            .spawn(move || {
                let mut registry = ConnectionRegistry::default();
                while let Ok(job) = rx.recv() {
                    job(&mut registry);
                }
            })
            .expect("failed to spawn rustman-sqlite-actor thread");
        tx
    })
}

/// Runs a blocking SQLite operation on the dedicated single-writer actor thread
/// and resolves asynchronously via a oneshot channel.
pub async fn run_db<T, F>(f: F) -> DbResult<T>
where
    T: Send + 'static,
    F: FnOnce(&mut ConnectionRegistry) -> DbResult<T> + Send + 'static,
{
    let (reply_tx, reply_rx) = oneshot::channel::<DbResult<T>>();
    let job: Job = Box::new(move |registry| {
        let outcome = f(registry);
        let _ = reply_tx.send(outcome);
    });
    sender().send(job).map_err(|_| DbError::ChannelClosed)?;
    reply_rx.await.map_err(|_| DbError::ChannelClosed)?
}
