// Insert-FX value tables (F06-G-A, F06-M-A). The Guitar Output stops are
// written out from their formula; the Multi-band compressor's stops from
// urx-router c0e3b764 (MBC_ATTACK_MS, MBC_RELEASE_MS, MBC_RATIO_STEPS and the
// band Gain law), each in integer units. Index + the rule's ordinal = raw.

import { frozen } from "./frozen.js";

/**
 * Guitar Output in tenths of a dB for raw 1…127: Number((40 *
 * Math.log10(raw / 127)).toFixed(1)), nominal labels, not a measured curve.
 * Raw 0 is −∞.
 */
export const GUITAR_OUTPUT_DECIDB: readonly number[] = frozen([
  -842, -721, -651, -601, -562, -530, -503, -480, -460, -442, -425, -410, -396, -383, -371, -360,
  -349, -339, -330, -321, -313, -305, -297, -289, -282, -276, -269, -263, -257, -251, -245, -239,
  -234, -229, -224, -219, -214, -210, -205, -201, -196, -192, -188, -184, -180, -176, -173, -169,
  -165, -162, -158, -155, -152, -149, -145, -142, -139, -136, -133, -130, -127, -125, -122, -119,
  -116, -114, -111, -109, -106, -103, -101, -99, -96, -94, -91, -89, -87, -85, -82, -80,
  -78, -76, -74, -72, -70, -68, -66, -64, -62, -60, -58, -56, -54, -52, -50, -49,
  -47, -45, -43, -42, -40, -38, -36, -35, -33, -31, -30, -28, -27, -25, -23, -22,
  -20, -19, -17, -16, -14, -13, -11, -10, -8, -7, -6, -4, -3, -1, 0,
]);

/** Multi-band compressor band Attack in ms, raw 0…29. */
export const MBC_ATTACK_MS: readonly number[] = frozen([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 20, 23, 26, 30, 35, 40, 50, 60, 70, 80, 100, 120, 140, 160, 180, 200,
]);

/** Multi-band compressor Release in ms, raw 0…23. */
export const MBC_RELEASE_MS: readonly number[] = frozen([
  10, 15, 25, 35, 45, 55, 65, 75, 85, 100, 115, 140, 170, 230, 340, 680, 850, 1000, 1200, 1500, 1700, 2000, 2400, 3000,
]);

/** Multi-band compressor band Ratio in tenths, raw 0…7: 1, 1.5, 2, 3, 5, 7, 10, 20. */
export const MBC_RATIO_TENTHS: readonly number[] = frozen([10, 15, 20, 30, 50, 70, 100, 200]);

/**
 * Multi-band compressor band Gain in dB for raw 1…55: 3 × raw − 63 for raw
 * 1…12 (−60…−27 dB), raw − 37 for raw 13…55 (−24…18 dB). Raw 0 is −∞.
 */
export const MBC_GAIN_DB: readonly number[] = frozen(Array.from({ length: 55 }, (_, index) => (index + 1 <= 12 ? 3 * (index + 1) - 63 : index + 1 - 37)));
