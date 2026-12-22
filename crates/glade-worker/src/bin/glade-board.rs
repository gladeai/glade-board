#[tokio::main]
async fn main() {
    glade_worker::run_board_main().await;
}
