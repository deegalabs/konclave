//! The box's randomness: two fresh round trips agree and differ from each other.

#[test]
fn os_rng_round_trips_agree_and_differ() {
    assert!(xwing_box::kat::os_rng_round_trip());
}
