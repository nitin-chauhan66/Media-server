use axum::http::{header, HeaderMap, HeaderValue};
use lumina_media::auth::{
    extract_token_from_headers, generate_session_token, hash_password_with_memory,
    hash_session_token, verify_password, SESSION_COOKIE_NAME,
};

#[test]
fn password_hash_and_verify_handles_valid_wrong_and_malformed_inputs() {
    let hash = hash_password_with_memory("correct-horse-battery", 1024).expect("hash should clamp");
    assert!(hash.starts_with("$argon2id$"));
    assert!(verify_password("correct-horse-battery", &hash));
    assert!(!verify_password("wrong-password", &hash));
    assert!(!verify_password("anything", "not-a-valid-phc-hash"));
}

#[test]
fn session_token_generation_and_hashing_are_well_formed() {
    let t1 = generate_session_token();
    let t2 = generate_session_token();
    assert_eq!(t1.len(), 64);
    assert!(t1.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_ne!(t1, t2);

    let h1 = hash_session_token(&t1);
    let h1_again = hash_session_token(&t1);
    assert_eq!(h1, h1_again);
    assert_eq!(h1.len(), 64);
    assert_ne!(h1, t1);
}

#[test]
fn extract_token_supports_bearer_case_and_cookie_precedence() {
    let mut headers = HeaderMap::new();
    assert_eq!(extract_token_from_headers(&headers), None);

    headers.insert(
        header::COOKIE,
        HeaderValue::from_str(&format!("other=1; {SESSION_COOKIE_NAME}=cookie_tok; z=2")).unwrap(),
    );
    assert_eq!(
        extract_token_from_headers(&headers).as_deref(),
        Some("cookie_tok")
    );

    headers.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("bearer   bearer_tok  "),
    );
    assert_eq!(
        extract_token_from_headers(&headers).as_deref(),
        Some("bearer_tok")
    );

    // Empty bearer falls back to cookie
    headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer   "));
    assert_eq!(
        extract_token_from_headers(&headers).as_deref(),
        Some("cookie_tok")
    );
}
