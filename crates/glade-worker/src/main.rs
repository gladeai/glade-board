#[tokio::main]
async fn main() {
    glade_worker::run_worker_main().await;
}
