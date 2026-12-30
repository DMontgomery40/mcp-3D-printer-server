/**
 * Where plate N (1-based) starts in the build frame, as Bambu Studio lays plates out (PartPlateList::compute_origin
 * and compute_colum_count): about sqrt(count) columns, each plate a bed plus a fifth from the next, rows toward -Y.
 */
export function plateOrigin(plate: number, plates: number, [width, depth]: [number, number]): [number, number] {
  const root = Math.sqrt(plates), rounded = Math.round(root);
  const columns = root > rounded ? rounded + 1 : rounded;
  const index = plate - 1;
  return [(index % columns) * width * 1.2, -Math.floor(index / columns) * depth * 1.2];
}
