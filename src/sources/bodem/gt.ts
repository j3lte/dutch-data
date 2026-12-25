/**
 * The grondwatertrap classes of the groundwater depth model. The raster gives 1 to 19, which is the position in the
 * legend (checked 2026-12-25 by comparing the drawn colours with the values).
 */
const NAMES = ["Ia", "Ib", "IIa", "IIb", "IIc", "IIIa", "IIIb", "IVu", "IVc", "Vao", "Vad", "Vbo", "Vbd", "VIo", "VId", "VIIo", "VIId", "VIIIo", "VIIId"];

/** undefined: not a code of the legend. */
export function gtName(code: number): string | undefined {
  return NAMES[code - 1];
}
