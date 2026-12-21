//! Operators running the lines.

/// Operator of a line, from its route id. The commercial name follows as a comment when the id does not tell it. Two
/// operators share line 237: the fleet number tells them apart.
pub fn operator_of(route_id: Option<&str>, vehicle_number: &str) -> &'static str {
    match route_id.unwrap_or_default() {
        "A" => "RD_LYON",
        "B" => "RD_LYON",
        "C" => "RD_LYON",
        "D" => "RD_LYON",
        "F1" => "RD_LYON",
        "F2" => "RD_LYON",
        "T1" => "RD_LYON",
        "T2" => "RD_LYON",
        "T3" => "RD_LYON",
        "T4" => "RD_LYON",
        "T5" => "RD_LYON",
        "T6" => "RD_LYON",
        "T7" => "RD_LYON",
        "RX" => "RD_LYON",
        "TB11" => "KEOLIS_LYON",
        "TB12" => "KEOLIS_LYON",
        "7601" => "RD_FLUVIAL_LYON", // NAVI1
        "C1" => "KEOLIS_LYON",
        "C2" => "KEOLIS_LYON",
        "C4" => "KEOLIS_LYON",
        "C5" => "KEOLIS_LYON",
        "C6" => "KEOLIS_LYON",
        "C8" => "KEOLIS_LYON",
        "C9" => "KEOLIS_LYON",
        "C10" => "KEOLIS_LYON",
        "C12" => "KEOLIS_LYON",
        "C13" => "KEOLIS_LYON",
        "C14" => "KEOLIS_LYON",
        "C15" => "KEOLIS_LYON",
        "C16" => "KEOLIS_LYON",
        "C17" => "KEOLIS_LYON",
        "C18" => "KEOLIS_LYON",
        "C20" => "KEOLIS_LYON",
        "C20EX" => "KEOLIS_LYON",
        "C21" => "KEOLIS_LYON",
        "C22" => "KEOLIS_LYON",
        "C22EX" => "KEOLIS_LYON",
        "C23" => "KEOLIS_LYON",
        "C24" => "KEOLIS_LYON",
        "C25" => "KEOLIS_LYON",
        "C26" => "KEOLIS_LYON",
        "C27" => "KEOLIS_LYON",
        "C200" => "COURRIERS_RHODANIENS",
        "C201" => "COURRIERS_RHODANIENS",
        "4252" => "KEOLIS_AUTOCARS_PLANCHE", // C202
        "4226" => "MAISAVIA",                // C203
        "5138" => "KEOLIS_AUTOCARS_PLANCHE", // C204
        "3087" => "TRANSDEV_RHONE_ALPES",    // C205
        "31" => "KEOLIS_LYON",
        "32B" => "KEOLIS_LYON", // 32
        "33" => "KEOLIS_LYON",
        "34" => "KEOLIS_LYON",
        "35" => "KEOLIS_LYON",
        "36" => "KEOLIS_LYON",
        "37" => "KEOLIS_LYON",
        "38" => "KEOLIS_LYON",
        "39" => "KEOLIS_LYON",
        "40" => "KEOLIS_LYON",
        "41" => "KEOLIS_LYON",
        "43" => "KEOLIS_LYON",
        "44" => "KEOLIS_AUTOCARS_PLANCHE",
        "45" => "KEOLIS_LYON",
        "46" => "KEOLIS_LYON",
        "49" => "KEOLIS_LYON",
        "50" => "KEOLIS_LYON",
        "52" => "KEOLIS_LYON",
        "52EX" => "KEOLIS_LYON",
        "54" => "KEOLIS_LYON",
        "55" => "KEOLIS_LYON",
        "57" => "KEOLIS_LYON",
        "59" => "KEOLIS_LYON",
        "60" => "KEOLIS_LYON",
        "61" => "KEOLIS_AUTOCARS_PLANCHE",
        "62" => "KEOLIS_LYON",
        "63" => "KEOLIS_LYON",
        "64" => "KEOLIS_LYON",
        "65" => "KEOLIS_LYON",
        "66" => "KEOLIS_LYON",
        "67" => "KEOLIS_LYON",
        "68" => "KEOLIS_LYON",
        "69" => "KEOLIS_LYON",
        "70" => "KEOLIS_LYON",
        "71" => "KEOLIS_LYON",
        "72" => "KEOLIS_AUTOCARS_PLANCHE",
        "76" => "KEOLIS_LYON",
        "77" => "MAISAVIA",
        "78" => "KEOLIS_LYON",
        "79" => "KEOLIS_LYON",
        "80" => "KEOLIS_LYON",
        "81" => "KEOLIS_LYON",
        "82" => "MAISAVIA",
        "84" => "MAISAVIA",
        "85" => "KEOLIS_LYON",
        "86" => "TRANSDEV_RHONE_ALPES",
        "87" => "KEOLIS_LYON",
        "88" => "KEOLIS_LYON",
        "89" => "KEOLIS_LYON",
        "89EX" => "KEOLIS_LYON",
        "90" => "KEOLIS_LYON",
        "93" => "KEOLIS_LYON",
        "95" => "KEOLIS_LYON",
        "96" => "TRANSDEV_RHONE_ALPES",
        "97" => "TRANSDEV_RHONE_ALPES",
        "98" => "KEOLIS_LYON",
        "98EX" => "KEOLIS_LYON",
        "99EX" => "KEOLIS_LYON",
        "102" => "KEOLIS_LYON",
        "103" => "KEOLIS_LYON",
        "104A" => "KEOLIS_LYON",
        "104B" => "KEOLIS_LYON",
        "105" => "KEOLIS_LYON",
        "106" => "COURRIERS_RHODANIENS",
        "106EX" => "COURRIERS_RHODANIENS",
        "107" => "KEOLIS_LYON",
        "108" => "KEOLIS_LYON",
        "109" => "KEOLIS_LYON",
        "110" => "KEOLIS_LYON",
        "110EX" => "KEOLIS_LYON",
        "111" => "KEOLIS_AUTOCARS_PLANCHE",
        "112" => "KEOLIS_AUTOCARS_PLANCHE",
        "114" => "KEOLIS_LYON",
        "115" => "KEOLIS_LYON",
        "116" => "KEOLIS_LYON",
        "117" => "KEOLIS_LYON",
        "118" => "KEOLIS_LYON",
        "119" => "KEOLIS_LYON",
        "120" => "KEOLIS_LYON",
        "121" => "KEOLIS_LYON",
        "122" => "KEOLIS_LYON",
        "123" => "PHILIBERT_TRANSPORT",
        "124" => "KEOLIS_LYON",
        "125" => "KEOLIS_LYON",
        "126" => "KEOLIS_LYON",
        "127" => "KEOLIS_LYON",
        "128" => "COURRIERS_RHODANIENS",
        "130" => "CARS_FAURE",
        "131" => "TRANSDEV_RHONE_ALPES",
        "132" => "TRANSDEV_RHONE_ALPES",
        "133" => "KEOLIS_LYON",
        "134" => "PHILIBERT_TRANSPORT",
        "135" => "KEOLIS_LYON",
        "136" => "TRANSDEV_RHONE_ALPES",
        "137" => "KEOLIS_LYON",
        "138" => "TRANSDEV_RHONE_ALPES",
        "139" => "CARS_FAURE",
        "140" => "KEOLIS_AUTOCARS_PLANCHE",
        "141" => "KEOLIS_LYON",
        "142" => "PHILIBERT_TRANSPORT",
        "143" => "KEOLIS_AUTOCARS_PLANCHE",
        "144" => "KEOLIS_LYON",
        "145" => "KEOLIS_LYON",
        "146" => "KEOLIS_LYON",
        "147" => "KEOLIS_LYON",
        "148" => "KEOLIS_LYON",
        "149" => "COURRIERS_RHODANIENS",
        "150" => "KEOLIS_LYON",
        "6025" => "TRANSDEV_VILLEFRANCHE_BEAUJOLAIS", // 151
        "6026" => "TRANSDEV_VILLEFRANCHE_BEAUJOLAIS", // 152
        "6027" => "TRANSDEV_VILLEFRANCHE_BEAUJOLAIS", // 153
        "6028" => "TRANSDEV_VILLEFRANCHE_BEAUJOLAIS", // 154
        "6029" => "TRANSDEV_VILLEFRANCHE_BEAUJOLAIS", // 155
        "6030" => "TRANSDEV_VILLEFRANCHE_BEAUJOLAIS", // 156
        "5005" => "MAISAVIA",                         // 161
        "2081" => "TRANSDEV_RHONE_ALPES",             // 164
        "3084" => "TRANSDEV_RHONE_ALPES",             // 165
        "3080" => "TRANSDEV_RHONE_ALPES",             // 211
        "3081" => "CARS_FAURE",                       // 212
        "3082" => "TRANSDEV_RHONE_ALPES",             // 213
        "3083" => "TRANSDEV_RHONE_ALPES",             // 214
        "5000" => "TRANSDEV_RHONE_ALPES",             // 215
        "2080" => "TRANSDEV_RHONE_ALPES",             // 216
        "2001" => "TRANSDEV_RHONE_ALPES",             // 217
        "5003" => "KEOLIS_AUTOCARS_PLANCHE",          // 218
        "5004" => "MAISAVIA",                         // 219
        "3085" => "TRANSDEV_RHONE_ALPES",             // 220
        "4131" => "KEOLIS_AUTOCARS_PLANCHE",          // 222
        "230" => "COURRIERS_RHODANIENS",
        "5001" => "KEOLIS_AUTOCARS_PLANCHE", // 231
        "232" => "COURRIERS_RHODANIENS",
        "5007" => "MAISAVIA",                                                     // 235
        "5008" => "TRANSDEV_RHONE_ALPES",                                         // 236
        "2002" if is_planche_number(vehicle_number) => "KEOLIS_AUTOCARS_PLANCHE", // 237
        "2002" => "TRANSDEV_RHONE_ALPES",                                         // 237
        "5009" => "MAISAVIA",                                                     // 238
        "2003" => "TRANSDEV_RHONE_ALPES",                                         // 239
        "2004" => "KEOLIS_AUTOCARS_PLANCHE",                                      // 240
        "4132" => "TRANSDEV_RHONE_ALPES",                                         // 241
        "4133" => "MAISAVIA",                                                     // 243
        "3086" => "TRANSDEV_RHONE_ALPES",                                         // 245
        "4134" => "KEOLIS_AUTOCARS_PLANCHE",                                      // 247
        "248" => "COURRIERS_RHODANIENS",
        "2006" => "AUTOCARS_VALLEE_AZERGUES", // 265
        "4135" => "MAISAVIA",                 // 285
        "BR60" => "KEOLIS_LYON",
        "N180" => "KEOLIS_LYON",
        "N181" => "CARS_FAURE",
        "N182" => "MAISAVIA",
        "N183" => "KEOLIS_LYON",
        "N184" => "PHILIBERT_TRANSPORT",
        "N185" => "TRANSDEV_RHONE_ALPES",
        "N186" => "KEOLIS_LYON",
        "N189" => "TRANSDEV_RHONE_ALPES",
        "N195" => "KEOLIS_LYON",
        "N196" => "KEOLIS_LYON",
        "N197" => "KEOLIS_LYON",
        "PL1" => "KEOLIS_LYON",
        "PL2" => "KEOLIS_LYON",
        "PL3" => "KEOLIS_LYON",
        "PL4" => "KEOLIS_LYON",
        "A32" => "PHILIBERT_TRANSPORT",
        "A71" => "PHILIBERT_TRANSPORT",
        "BGS3" => "KEOLIS_LYON",
        "BGS5" => "KEOLIS_LYON",
        "TS" => "RD_LYON",
        "BRMA" => "KEOLIS_LYON",
        "BRMB" => "KEOLIS_LYON",
        "BRMC" => "KEOLIS_LYON",
        "BRMD" => "KEOLIS_LYON",
        "BRF1" => "KEOLIS_LYON",
        "BRF2" => "KEOLIS_LYON",
        "BRT1" => "KEOLIS_LYON",
        "BRT2" => "KEOLIS_LYON",
        "BRT3" => "KEOLIS_LYON",
        "BRT4" => "KEOLIS_LYON",
        "BRT5" => "KEOLIS_LYON",
        "BRT6" => "KEOLIS_LYON",
        "BRT7" => "KEOLIS_LYON",
        _ => "INCONNU",
    }
}

/// Fleet numbers of Keolis Autocars Planche: they start with 1 or 2, followed by five digits.
fn is_planche_number(vehicle_number: &str) -> bool {
    let bytes = vehicle_number.as_bytes();
    bytes.len() >= 6 && matches!(bytes[0], b'1' | b'2') && bytes[1..6].iter().all(u8::is_ascii_digit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_operators() {
        assert_eq!(operator_of(Some("T3"), "850"), "RD_LYON");
        assert_eq!(operator_of(Some("2002"), "123456"), "KEOLIS_AUTOCARS_PLANCHE");
        assert_eq!(operator_of(Some("2002"), "3456"), "TRANSDEV_RHONE_ALPES");
        assert_eq!(operator_of(Some("unknown"), "1"), "INCONNU");
        assert_eq!(operator_of(None, "1"), "INCONNU");
    }
}
