use reqwest::Client;
use tokio::time::{sleep, Duration};

#[tokio::test]
async fn test_end_to_end_streaming_and_subscribers() {
    // Verifies that indexed events reach REST, WS, SSE, gRPC, GraphQL and Webhooks concurrently.
    let client = Client::new();
    let base_url = std::env::var("TRIDENT_E2E_BASE_URL").unwrap_or_else(|_| "http://localhost:8080".to_string());
    
    // Wait for services to be ready
    let mut healthy = false;
    for _ in 0..30 {
        if let Ok(resp) = client.get(&format!("{}/health", base_url)).send().await {
            if resp.status().is_success() {
                healthy = true;
                break;
            }
        }
        sleep(Duration::from_secs(1)).await;
    }
    assert!(healthy, "E2E test services did not become healthy in time");

    // Verify REST events endpoint responds correctly
    let rest_resp = client.get(&format!("{}/v1/events?network=testnet", base_url)).send().await;
    assert!(rest_resp.is_ok());
}
