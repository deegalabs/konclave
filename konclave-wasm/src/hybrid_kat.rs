//! Step 0 of the hybrid box: the upstream vectors on wasm32, behind the `hybrid` feature.
//!
//! Off by default, so the module the app runs is unchanged. The exports below exist only so vitest
//! can run the pinned X-Wing and ML-KEM-768 vectors over a wasm32 build of the same crates the
//! native tests run (`crates/xwing-box`). Nothing in the app calls them.

/// Two fresh keys round-tripped with the box's `OsRng`, which must differ: see
/// `xwing_box::kat::os_rng_round_trip`. Proves the randomness path the vectors do not touch.
pub fn os_rng_round_trip() -> bool {
    xwing_box::kat::os_rng_round_trip()
}

#[cfg(target_arch = "wasm32")]
mod js {
    use wasm_bindgen::prelude::*;
    use xwing_box::kat;

    fn arr<const N: usize>(b: &[u8], what: &str) -> Result<[u8; N], JsValue> {
        b.try_into()
            .map_err(|_| JsValue::from_str(&format!("{what}: expected {N} bytes, got {}", b.len())))
    }

    #[wasm_bindgen(js_name = hybridKatXwingPublicKey)]
    pub fn xwing_public_key(seed: &[u8]) -> Result<Vec<u8>, JsValue> {
        Ok(kat::xwing_public_key(arr(seed, "seed")?).to_vec())
    }

    /// The ciphertext then the 32-byte shared key; an error names the refused key.
    #[wasm_bindgen(js_name = hybridKatXwingEncapsulate)]
    pub fn xwing_encapsulate(pk: &[u8], eseed: &[u8]) -> Result<Vec<u8>, JsValue> {
        let (ct, ss) = kat::xwing_encapsulate(pk, &arr(eseed, "eseed")?)
            .map_err(|e| JsValue::from_str(&format!("{e:?}")))?;
        Ok([&ct[..], &ss[..]].concat())
    }

    /// The shared key, or undefined when the ciphertext is refused.
    #[wasm_bindgen(js_name = hybridKatXwingDecapsulate)]
    pub fn xwing_decapsulate(seed: &[u8], ct: &[u8]) -> Result<Option<Vec<u8>>, JsValue> {
        Ok(kat::xwing_decapsulate(arr(seed, "seed")?, ct).map(|k| k.to_vec()))
    }

    /// The encapsulation key then the expanded decapsulation key.
    #[wasm_bindgen(js_name = hybridKatMlKem768KeyGen)]
    pub fn ml_kem_768_keygen(d: &[u8], z: &[u8]) -> Result<Vec<u8>, JsValue> {
        let (ek, dk) = kat::ml_kem_768_keygen(arr(d, "d")?, arr(z, "z")?);
        Ok([&ek[..], &dk[..]].concat())
    }

    /// The ciphertext then the shared key, or undefined when the key is refused.
    #[wasm_bindgen(js_name = hybridKatMlKem768Encapsulate)]
    pub fn ml_kem_768_encapsulate(ek: &[u8], m: &[u8]) -> Result<Option<Vec<u8>>, JsValue> {
        Ok(kat::ml_kem_768_encapsulate(ek, arr(m, "m")?).map(|(c, k)| [&c[..], &k[..]].concat()))
    }

    #[wasm_bindgen(js_name = hybridKatMlKem768Decapsulate)]
    pub fn ml_kem_768_decapsulate(dk: &[u8], ct: &[u8]) -> Option<Vec<u8>> {
        kat::ml_kem_768_decapsulate(dk, ct).map(|k| k.to_vec())
    }

    #[wasm_bindgen(js_name = hybridKatOsRngRoundTrip)]
    pub fn os_rng_round_trip() -> bool {
        super::os_rng_round_trip()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn os_rng_round_trip_agrees() {
        assert!(super::os_rng_round_trip());
    }
}
